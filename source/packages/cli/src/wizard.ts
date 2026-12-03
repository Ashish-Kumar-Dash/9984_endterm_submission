import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { CURATED_MODELS, modelsDir, type CuratedModel } from './catalog.ts';
import { writeAclConfig } from './config-writer.ts';
import { detectEnvironment, type EnvReport } from './detect.ts';
import {
  downloadFile,
  installDocker,
  installFoundry,
  installLlamaCpp,
  installOllama,
  installPackages,
  installTor,
  pullOllamaModel,
} from './installers.ts';
import {
  getDockerUiUrl,
  launchApp,
  openUrlInBrowser,
  startDockerBackground,
  stopDockerBackground,
  streamDockerLogs,
  switchToCleanMain,
} from './launcher.ts';
import { confirm, cyan, green, input, prepareStreamScreen, red, select, setStepContext, showCard, statusLine, yellow } from './ui.ts';

type RunModeChoice = 'gpu' | 'cpu' | 'docker' | 'stub';
type RuntimeChoice = 'ollama' | 'llamacpp';

async function confirmBranchIfAhead(report: EnvReport): Promise<void> {
  const g = report.git;
  if (!g.isRepo || !g.repoRoot || !g.hasLocalChanges) return;

  const details: string[] = [];
  if (g.branch && g.branch !== 'main') details.push(`branch ${g.branch}`);
  if (g.aheadOfMain > 0) details.push(`+${g.aheadOfMain} ahead of main`);
  if (g.dirty) details.push('uncommitted changes');

  setStepContext({ subtitle: `Git status: ${details.join(' · ')}` });
  const choice = await select<'current' | 'main'>(
    `Current branch (${g.branch ?? 'HEAD'}) has changes ahead of main. Which do you want to run?`,
    [
      {
        value: 'current',
        label: `Run current branch (${g.branch ?? 'HEAD'})`,
        badge: details[0] ?? 'local changes',
        badgeTone: 'ok',
        hint: 'Includes your local commits/edits',
      },
      {
        value: 'main',
        label: 'Run main branch only',
        badge: 'clean main',
        badgeTone: 'warn',
        hint: g.dirty ? 'Auto-stashes uncommitted changes and checks out main' : 'Checks out main branch',
      },
    ],
  );

  if (choice === 'main') {
    const res = switchToCleanMain(g.repoRoot, g.dirty);
    if (!res.ok) {
      throw new Error(`Could not switch to main: ${res.error ?? 'unknown git error'}`);
    }
    if (res.stashed) statusLine('info', 'Stashed uncommitted changes (`git stash list` to recover).');
    statusLine('ok', 'Switched to main branch.');
  }
}

async function chooseModel(
  runtime: RuntimeChoice,
  gpu: boolean,
  report: EnvReport,
): Promise<{ model: string; profile: string } | null> {
  const pulledSet = new Set(report.ollama.models.map((m) => m.toLowerCase()));
  const localFiles = new Set(report.llamaCpp.localModels.map((p) => basename(p).toLowerCase()));

  for (;;) {
    const options = CURATED_MODELS.map((m: CuratedModel) => {
      const ready =
        runtime === 'ollama'
          ? pulledSet.has(m.ollamaTag.toLowerCase()) || pulledSet.has(`${m.ollamaTag}:latest`.toLowerCase())
          : localFiles.has(m.ggufFile.toLowerCase());
      const badge = ready ? 'ready' : `${m.sizeLabel}`;
      const rec =
        (gpu && m.recommendedFor === 'gpu') || (!gpu && m.recommendedFor === 'cpu') || m.recommendedFor === 'both'
          ? 'Recommended · '
          : '';
      return {
        value: m.id,
        label: m.label,
        badge,
        badgeTone: (ready ? 'ok' : 'dim') as 'ok' | 'dim',
        hint: `${rec}${m.note}`,
      };
    });

    const pickedId = await select('Choose a model to use (or pull):', [
      ...options,
      { value: '__custom__', label: 'Enter a custom model…', hint: runtime === 'ollama' ? 'Any Ollama tag (e.g. llama3.2:3b)' : 'Local .gguf path or HTTPS URL' },
      { value: '__back__', label: '← Go back' },
    ]);

    if (pickedId === '__back__') return null;

    if (pickedId === '__custom__') {
      if (runtime === 'ollama') {
        const tag = await input('Ollama model tag', {
          placeholder: 'llama3.2:3b or qwen3:4b',
        });
        const isPulled = pulledSet.has(tag.toLowerCase());
        if (!isPulled) {
          const okPull = await confirm(`Pull "${tag}" via Ollama now?`, true);
          if (!okPull) continue;
          prepareStreamScreen(`Pulling ${tag} via Ollama`);
          const ok = await pullOllamaModel(tag, report.ollama.bin ?? 'ollama');
          if (!ok) {
            await confirm(`Could not pull "${tag}". Try another model?`, true);
            continue;
          }
        }
        return { model: tag, profile: 'default' };
      }
      const raw = await input('Path to .gguf file or HTTPS download URL', {
        placeholder: 'C:/models/model.gguf or https://...',
      });
      if (/^https?:\/\//i.test(raw)) {
        const fileName = basename(new URL(raw).pathname) || 'custom-model.gguf';
        const dest = join(modelsDir(), fileName.endsWith('.gguf') ? fileName : `${fileName}.gguf`);
        const okDl = await confirm(`Download ${fileName}?`, true);
        if (!okDl) continue;
        prepareStreamScreen(`Downloading ${fileName}`, dest);
        await downloadFile(raw, dest);
        return { model: dest, profile: 'default' };
      }
      if (!existsSync(raw)) {
        await confirm(`File not found: ${raw}. Try again?`, true);
        continue;
      }
      return { model: raw, profile: 'default' };
    }

    const chosen = CURATED_MODELS.find((m) => m.id === pickedId)!;
    if (runtime === 'ollama') {
      const ready = pulledSet.has(chosen.ollamaTag.toLowerCase()) || pulledSet.has(`${chosen.ollamaTag}:latest`.toLowerCase());
      if (!ready) {
        const okPull = await confirm(`Pull ${chosen.label} (${chosen.sizeLabel}) via Ollama now?`, true);
        if (!okPull) continue;
        prepareStreamScreen(`Pulling ${chosen.label}`, `ollama pull ${chosen.ollamaTag}`);
        const ok = await pullOllamaModel(chosen.ollamaTag, report.ollama.bin ?? 'ollama');
        if (!ok) {
          await confirm(`Failed to pull ${chosen.ollamaTag}. Pick another model?`, true);
          continue;
        }
      }
      return { model: chosen.ollamaTag, profile: chosen.profile };
    }

    const dest = join(modelsDir(), chosen.ggufFile);
    if (!existsSync(dest)) {
      const okDl = await confirm(`Download ${chosen.label} (${chosen.sizeLabel}) now?`, true);
      if (!okDl) continue;
      prepareStreamScreen(`Downloading ${chosen.label}`, dest);
      await downloadFile(chosen.ggufUrl, dest);
    }
    return { model: dest, profile: chosen.profile };
  }
}

async function chooseRuntimeAndModel(
  gpu: boolean,
  report: EnvReport,
  appRoot: string,
  trail: string[],
): Promise<{ provider: RuntimeChoice; model: string; profile: string; llamaBin?: string } | null> {
  let current = report;
  for (;;) {
    setStepContext({ step: 2, totalSteps: 3, trail });
    const runtime = await select<RuntimeChoice | 'back'>('Which local model runtime do you want to use?', [
      {
        value: 'ollama',
        label: 'Ollama',
        badge: current.ollama.installed ? (current.ollama.running ? 'installed · running' : 'installed') : 'not installed',
        badgeTone: current.ollama.installed ? 'ok' : 'warn',
        hint: 'Easiest model pulling & automatic GPU management',
      },
      {
        value: 'llamacpp',
        label: 'llama.cpp (llama-server)',
        badge: current.llamaCpp.installed ? 'installed' : 'not installed',
        badgeTone: current.llamaCpp.installed ? 'ok' : 'warn',
        hint: 'Lightweight direct GGUF runner (Vulkan/CUDA/Metal/CPU)',
      },
      { value: 'back', label: '← Go back' },
    ]);

    if (runtime === 'back') return null;

    if (runtime === 'ollama' && !current.ollama.installed) {
      const yes = await confirm('Ollama is not installed. Would you like to install Ollama now?', true);
      if (!yes) continue;
      prepareStreamScreen('Installing Ollama');
      const ok = await installOllama();
      if (!ok) continue;
      current = await detectEnvironment(appRoot);
    }

    let llamaBin = current.llamaCpp.bin ?? undefined;
    if (runtime === 'llamacpp' && !current.llamaCpp.installed) {
      const yes = await confirm('llama.cpp is not installed. Would you like to install llama.cpp now?', true);
      if (!yes) continue;
      prepareStreamScreen('Installing llama.cpp');
      const bin = await installLlamaCpp();
      if (!bin) continue;
      current = await detectEnvironment(appRoot);
      llamaBin = current.llamaCpp.bin ?? bin;
    }

    setStepContext({ step: 2, totalSteps: 3, trail: [...trail, runtime === 'ollama' ? 'Ollama' : 'llama.cpp'] });
    const picked = await chooseModel(runtime, gpu, current);
    if (!picked) continue;
    return {
      provider: runtime,
      model: picked.model,
      profile: picked.profile,
      ...(llamaBin ? { llamaBin } : {}),
    };
  }
}

export async function runDockerControlMenu(
  appRoot: string,
  dockerBin: string,
  network: 'sepolia' | 'anvil',
  modelPath?: string,
): Promise<void> {
  for (;;) {
    const r = await detectEnvironment(appRoot);
    const running = r.docker.containerRunning;
    const url = running ? getDockerUiUrl(dockerBin) : null;
    setStepContext({
      subtitle: `Docker (mp2-acl) · ${running ? 'running in background' : 'stopped'} · ${network}`,
    });

    const action = await select<string>('Docker Container Control:', [
      ...(running
        ? [
            {
              value: 'open',
              label: 'Open Web UI in browser',
              badge: url ? 'ready' : 'starting',
              badgeTone: (url ? 'ok' : 'warn') as 'ok' | 'warn',
              hint: url ?? 'Waiting for #token= URL in logs…',
            },
            { value: 'logs', label: 'View live container logs', hint: 'Press Ctrl+C anytime to return to this menu' },
            { value: 'rebuild', label: 'Rebuild & restart container', hint: 'Applies latest source changes in background' },
            { value: 'stop', label: 'Stop Docker container', hint: 'Runs docker compose down' },
          ]
        : [
            { value: 'start', label: 'Start Docker container in background', badge: 'recommended', badgeTone: 'ok' as const, hint: 'Runs docker compose up -d' },
            { value: 'rebuild', label: 'Rebuild & start Docker container', hint: 'Builds fresh image and runs in background' },
          ]),
      { value: 'back', label: running ? '← Back to main menu (keep running in background)' : '← Back to main menu' },
    ]);

    if (action === 'back') return;
    if (action === 'open') {
      const target = getDockerUiUrl(dockerBin);
      if (target) openUrlInBrowser(target);
      else await confirm('UI token URL not found in logs yet. Refresh?', true);
      continue;
    }
    if (action === 'logs') {
      prepareStreamScreen('Docker Container Logs (mp2-acl)', 'Press Ctrl+C to return to the CLI menu');
      await streamDockerLogs(dockerBin);
      continue;
    }
    if (action === 'stop') {
      prepareStreamScreen('Stopping Docker Container');
      await stopDockerBackground(appRoot, dockerBin);
      continue;
    }
    if (action === 'start' || action === 'rebuild') {
      await confirmBranchIfAhead(r);
      prepareStreamScreen(action === 'rebuild' ? 'Rebuilding Docker Container' : 'Starting Docker Container', `${network} · background`);
      const { url: startedUrl } = await startDockerBackground({
        appRoot,
        dockerBin,
        network,
        ...(modelPath ? { modelPath } : {}),
        rebuild: action === 'rebuild',
      });
      if (startedUrl) openUrlInBrowser(startedUrl);
    }
  }
}

function dockerStatusHint(docker: EnvReport['docker']): string {
  const distro = process.env.WSL_DISTRO_NAME ?? 'your WSL distro';
  switch (docker.reason) {
    case 'wsl_integration_disabled':
      return `Docker Desktop WSL integration is disabled for ${distro}. Enable it in Docker Desktop -> Settings -> Resources -> WSL Integration, then press Enter.`;
    case 'permission_denied':
      return 'Docker socket permission denied in WSL. Run `sudo usermod -aG docker $USER && newgrp docker`, then press Enter.';
    case 'compose_missing':
      return 'Docker daemon is running, but `docker compose` is missing. Install `docker-compose-plugin` (or update Docker Desktop), then press Enter.';
    case 'daemon_stopped':
      return docker.wsl
        ? 'Docker daemon is not running. Start Docker Desktop on Windows (or `sudo service docker start` inside WSL), then press Enter.'
        : 'Docker daemon is not running. Start Docker Desktop, then press Enter.';
    default:
      return 'Docker is not available. Install or start Docker, then press Enter.';
  }
}

export async function runDoctorScreen(appRoot: string, waitForKey = false): Promise<EnvReport> {
  const r = await detectEnvironment(appRoot);
  setStepContext({ subtitle: 'Environment & Hardware Diagnostics' });
  const mark = (ok: boolean, warn = false) => (ok ? green('✓') : warn ? yellow('!') : red('✗'));
  const via = r.docker.viaWindowsInterop ? ' (Windows interop)' : '';
  const dockerLabel = !r.docker.installed
    ? 'not installed (optional)'
    : r.docker.containerRunning
      ? `installed${via} · mp2-acl running`
      : r.docker.running
        ? `installed${via} · daemon running`
        : r.docker.reason === 'wsl_integration_disabled'
          ? 'installed · WSL integration disabled'
          : r.docker.reason === 'permission_denied'
            ? 'installed · socket permission denied'
            : r.docker.reason === 'compose_missing'
              ? 'installed · compose plugin missing'
              : `installed${via} · daemon stopped`;
  const gitLabel = r.git.isRepo
    ? `${r.git.branch ?? 'HEAD'}${r.git.aheadOfMain > 0 ? ` (+${r.git.aheadOfMain} ahead of main)` : ''}${r.git.dirty ? ' · uncommitted changes' : ''}`
    : 'not a git checkout';
  const rows = [
    `${mark(r.node.ok)} Node.js: ${r.node.version}${r.node.ok ? '' : ' (need >= 24.15 and < 27)'}`,
    `${mark(r.pnpm.ok, true)} pnpm: ${r.pnpm.version ?? 'not found'}`,
    `${mark(r.packagesInstalled)} Packages: ${r.packagesInstalled ? 'installed' : 'missing'}`,
    `${mark(r.uiBuilt, true)} Web UI: ${r.uiBuilt ? 'built' : 'will build on first start'}`,
    `${cyan('•')} Hardware: ${r.gpu.name ?? 'CPU only'} (${r.ramGb} GB RAM)`,
    `${cyan('•')} Git: ${gitLabel}`,
    `${mark(r.ollama.installed, true)} Ollama: ${r.ollama.installed ? (r.ollama.running ? `installed · running (${r.ollama.models.length} models)` : 'installed') : 'not installed'}`,
    `${mark(r.llamaCpp.installed, true)} llama.cpp: ${r.llamaCpp.installed ? `${r.llamaCpp.bin}` : 'not installed'}`,
    `${mark(r.docker.installed, true)} Docker: ${dockerLabel}`,
    `${mark(r.foundry.installed, true)} Foundry (anvil): ${r.foundry.installed ? 'installed' : 'not installed (optional)'}`,
    `${mark(r.tor.installed, true)} Tor: ${r.tor.installed ? 'installed' : 'not installed (optional)'}`,
  ];
  if (waitForKey) {
    await select('Environment Check', [{ value: 'back', label: '← Back to main menu' }], rows);
  } else {
    showCard('Environment Check', rows);
  }
  return r;
}

export async function runFirstTimeSetup(appRoot: string): Promise<void> {
  setStepContext({ step: 1, totalSteps: 3, trail: ['Checking system…'] });
  let report = await detectEnvironment(appRoot);

  if (!report.packagesInstalled) {
    const yes = await confirm('Workspace dependencies are not installed yet. Install them now?', true);
    if (yes) {
      prepareStreamScreen('Installing Workspace Dependencies');
      const ok = await installPackages(appRoot);
      if (!ok) throw new Error('pnpm install failed.');
      report = await detectEnvironment(appRoot);
    }
  }

  let provider: 'ollama' | 'llamacpp' | 'stub' | 'docker' = 'stub';
  let gpu = false;
  let model: string | undefined;
  let profile: string | undefined;
  let llamaServerBin: string | undefined;

  for (;;) {
    setStepContext({ step: 1, totalSteps: 3, trail: [`${report.ramGb} GB RAM`] });
    const dockerBadge = report.docker.containerRunning
      ? 'running'
      : report.docker.running
        ? 'Docker ready'
        : report.docker.installed
          ? 'Docker stopped'
          : 'not installed';
    const mode = await select<RunModeChoice>('How do you want to run Heimdall?', [
      {
        value: 'gpu',
        label: 'Local model on GPU',
        badge: report.gpu.detected ? report.gpu.name ?? 'GPU detected' : 'no discrete GPU detected',
        badgeTone: report.gpu.detected ? 'ok' : 'warn',
        hint: 'Fastest (~4s per request)',
      },
      {
        value: 'cpu',
        label: 'Local model on CPU',
        badge: `${report.ramGb} GB RAM`,
        badgeTone: 'dim',
        hint: 'Works on any laptop without a GPU',
      },
      {
        value: 'docker',
        label: 'Docker container (all-in-one)',
        badge: dockerBadge,
        badgeTone: report.docker.running ? 'ok' : 'warn',
        hint: 'Runs API, UI, Anvil, llama-server & Tor in background',
      },
      {
        value: 'stub',
        label: 'No AI model (Stub mode)',
        badge: 'instant',
        badgeTone: 'dim',
        hint: 'Scripted planner for quick UI / wallet testing',
      },
    ]);

    if (mode === 'stub') {
      provider = 'stub';
      gpu = false;
      break;
    }

    if (mode === 'docker') {
      if (!report.docker.installed) {
        const yes = await confirm('Docker is not installed. Would you like to install Docker now?', true);
        if (!yes) continue;
        prepareStreamScreen('Installing Docker');
        const ok = await installDocker();
        if (!ok) continue;
        report = await detectEnvironment(appRoot);
      }
      if (!report.docker.running) {
        const retry = await confirm(dockerStatusHint(report.docker), true);
        if (!retry) continue;
        report = await detectEnvironment(appRoot);
        if (!report.docker.running) continue;
      }

      provider = 'docker';
      gpu = false;
      setStepContext({ step: 2, totalSteps: 3, trail: ['Docker'] });
      const wantModel = await select<'gguf' | 'stub' | 'back'>('Choose AI model mode for the Docker container:', [
        { value: 'gguf', label: 'Use / download a GGUF model', badge: 'recommended', badgeTone: 'ok', hint: 'Mounted into container at /models' },
        { value: 'stub', label: 'No AI model (Stub mode)', hint: 'Starts container with --stub' },
        { value: 'back', label: '← Go back' },
      ]);
      if (wantModel === 'back') continue;
      if (wantModel === 'gguf') {
        const picked = await chooseModel('llamacpp', false, report);
        if (!picked) continue;
        model = picked.model;
        profile = picked.profile;
      }
      break;
    }

    gpu = mode === 'gpu';
    if (gpu && !report.gpu.detected) {
      const proceed = await confirm('No discrete GPU was detected. Continue with GPU mode anyway?', false);
      if (!proceed) continue;
    }

    const picked = await chooseRuntimeAndModel(gpu, report, appRoot, [gpu ? 'GPU' : 'CPU']);
    if (!picked) continue;
    provider = picked.provider;
    model = picked.model;
    profile = picked.profile;
    llamaServerBin = picked.llamaBin;
    break;
  }

  const trail = [
    provider === 'docker' ? 'Docker' : provider === 'stub' ? 'Stub mode' : gpu ? 'GPU' : 'CPU',
    ...(provider === 'stub' || provider === 'docker' ? [] : [provider === 'ollama' ? 'Ollama' : 'llama.cpp']),
    ...(model ? [basename(model)] : []),
  ];

  let network: 'sepolia' | 'anvil' = 'sepolia';
  for (;;) {
    setStepContext({ step: 3, totalSteps: 3, trail });
    network = await select<'sepolia' | 'anvil'>('Which Ethereum network do you want to start on?', [
      { value: 'sepolia', label: 'Sepolia testnet', badge: 'MetaMask', badgeTone: 'ok', hint: 'Real testnet; MetaMask signs' },
      {
        value: 'anvil',
        label: 'Anvil (local test chain)',
        badge: provider === 'docker' ? 'bundled in Docker' : report.foundry.installed ? 'Foundry installed' : 'Foundry not installed',
        badgeTone: provider === 'docker' || report.foundry.installed ? 'ok' : 'warn',
        hint: 'Instant local chain with pre-funded test ETH & tokens',
      },
    ]);
    if (provider !== 'docker' && network === 'anvil' && !report.foundry.installed) {
      const yes = await confirm('Foundry (anvil) is not installed. Install Foundry automatically now?', true);
      if (!yes) continue;
      prepareStreamScreen('Installing Foundry');
      const ok = await installFoundry();
      if (!ok) {
        await confirm('Foundry installation failed. Press Enter to continue.', true);
        continue;
      }
    }
    break;
  }

  if (provider !== 'docker' && network === 'sepolia' && !report.tor.installed) {
    setStepContext({ step: 3, totalSteps: 3, trail: [...trail, 'Sepolia'] });
    const wantTor = await confirm('Install Tor for private Sepolia RPC routing? (Optional — changeable in Settings)', false);
    if (wantTor) {
      prepareStreamScreen('Installing Tor');
      await installTor();
    }
  }

  writeAclConfig({
    envPath: report.envFile.path,
    provider,
    gpu,
    ...(model ? { model } : {}),
    ...(llamaServerBin ? { llamaServerBin } : {}),
    ...(profile ? { profile } : {}),
    defaultNetwork: network,
  });

  await confirmBranchIfAhead(report);

  if (provider === 'docker') {
    const dockerBin = report.docker.bin ?? 'docker';
    prepareStreamScreen('Starting Heimdall Container', `${network} · You can always change these in the Settings tab.`);
    const { url } = await startDockerBackground({
      appRoot,
      dockerBin,
      network,
      ...(model ? { modelPath: model } : {}),
    });
    if (url) openUrlInBrowser(url);
    await runDockerControlMenu(appRoot, dockerBin, network, model);
    return;
  }

  prepareStreamScreen('Starting Heimdall', `${network} · ${provider}${model ? ` · ${basename(model)}` : ''} · You can always change these in the Settings tab.`);
  await launchApp({
    appRoot,
    network,
    mode: provider,
    ...(profile ? { profile } : {}),
    openBrowser: true,
  });
}

export async function runSettingsMenu(appRoot: string): Promise<void> {
  for (;;) {
    const report = await detectEnvironment(appRoot);
    const v = report.envFile.values;
    const mode = (
      v.ACL_RUN_MODE === 'docker'
        ? 'docker'
        : v.ACL_RUN_MODE === 'stub'
          ? 'stub'
          : v.ACL_LLM_PROVIDER === 'ollama'
            ? 'ollama'
            : 'llamacpp'
    ) as 'ollama' | 'llamacpp' | 'stub' | 'docker';
    const net = (v.ACL_DEFAULT_NETWORK === 'anvil' ? 'anvil' : 'sepolia') as 'sepolia' | 'anvil';
    const gpu = v.ACL_LLAMA_GPU === 'on';
    const curModel = mode === 'stub' ? undefined : mode === 'ollama' ? v.ACL_LLM_MODEL : v.ACL_LLAMA_MODEL;
    const modelLabel = mode === 'stub' ? 'stub' : curModel ? basename(curModel) : 'not set';

    setStepContext({ subtitle: 'Settings — pick any item to update' });
    const picked = await select<'compute' | 'model' | 'runtime' | 'network' | 'tor' | 'back'>(
      'Which setting do you want to change?',
      [
        {
          value: 'compute',
          label: 'Compute hardware (CPU ↔ GPU)',
          badge: gpu ? 'GPU' : 'CPU',
          badgeTone: gpu ? 'ok' : 'dim',
          hint: 'Also changeable live in the Web UI Settings tab',
        },
        {
          value: 'model',
          label: 'AI model (switch / pull)',
          badge: modelLabel,
          badgeTone: 'ok',
          hint: mode === 'stub' ? 'Currently in Stub mode (pick Runtime to enable a model)' : 'Switch curated model or enter custom tag / GGUF',
          disabled: mode === 'stub',
        },
        {
          value: 'runtime',
          label: 'Runtime / Mode (Ollama / llama.cpp / Docker / Stub)',
          badge: mode,
          badgeTone: 'ok',
          hint: 'Change how the local model or container runs',
        },
        {
          value: 'network',
          label: 'Default network (Sepolia / Anvil)',
          badge: net,
          badgeTone: 'ok',
          hint: 'Choose which chain starts by default',
        },
        {
          value: 'tor',
          label: 'Tor (private Sepolia RPC routing)',
          badge: report.tor.installed ? 'installed' : 'not installed',
          badgeTone: report.tor.installed ? 'ok' : 'warn',
          hint: report.tor.installed ? 'Toggle Tor routing inside the Web UI Settings tab' : 'Install Tor for private Sepolia RPCs',
        },
        { value: 'back', label: '← Back to main menu' },
      ],
    );

    if (picked === 'back') return;

    if (picked === 'compute') {
      const nextGpu = await select<boolean>('Choose compute hardware:', [
        {
          value: true,
          label: 'GPU',
          badge: report.gpu.detected ? (report.gpu.name ?? 'detected') : 'no discrete GPU detected',
          badgeTone: report.gpu.detected ? 'ok' : 'warn',
        },
        { value: false, label: 'CPU', badge: `${report.ramGb} GB RAM`, badgeTone: 'dim' },
      ]);
      writeAclConfig({
        envPath: report.envFile.path,
        provider: mode,
        gpu: nextGpu,
        ...(curModel ? { model: curModel } : {}),
        ...(v.ACL_LLAMA_SERVER ? { llamaServerBin: v.ACL_LLAMA_SERVER } : {}),
        ...(v.ACL_MODEL_PROFILE ? { profile: v.ACL_MODEL_PROFILE } : {}),
        defaultNetwork: net,
      });
      continue;
    }

    if (picked === 'model') {
      const rt: RuntimeChoice = mode === 'ollama' ? 'ollama' : 'llamacpp';
      const chosen = await chooseModel(rt, gpu, report);
      if (chosen) {
        writeAclConfig({
          envPath: report.envFile.path,
          provider: mode,
          gpu,
          model: chosen.model,
          ...(v.ACL_LLAMA_SERVER ? { llamaServerBin: v.ACL_LLAMA_SERVER } : {}),
          profile: chosen.profile,
          defaultNetwork: net,
        });
      }
      continue;
    }

    if (picked === 'runtime') {
      const nextMode = await select<'ollama' | 'llamacpp' | 'docker' | 'stub' | 'back'>('Choose runtime / mode:', [
        {
          value: 'ollama',
          label: 'Ollama',
          badge: report.ollama.installed ? 'installed' : 'not installed',
          badgeTone: report.ollama.installed ? 'ok' : 'warn',
        },
        {
          value: 'llamacpp',
          label: 'llama.cpp (llama-server)',
          badge: report.llamaCpp.installed ? 'installed' : 'not installed',
          badgeTone: report.llamaCpp.installed ? 'ok' : 'warn',
        },
        {
          value: 'docker',
          label: 'Docker container (all-in-one)',
          badge: report.docker.running ? 'ready' : report.docker.installed ? 'stopped' : 'not installed',
          badgeTone: report.docker.running ? 'ok' : 'warn',
        },
        { value: 'stub', label: 'No AI model (Stub mode)', badge: 'instant', badgeTone: 'dim' },
        { value: 'back', label: '← Cancel' },
      ]);
      if (nextMode === 'back') continue;

      let nextModel: string | undefined;
      let nextProfile: string | undefined;
      let nextLlamaBin = v.ACL_LLAMA_SERVER;

      if (nextMode === 'ollama') {
        let cur = report;
        if (!cur.ollama.installed) {
          if (!(await confirm('Ollama is not installed. Install Ollama now?', true))) continue;
          prepareStreamScreen('Installing Ollama');
          if (!(await installOllama())) continue;
          cur = await detectEnvironment(appRoot);
        }
        const m = await chooseModel('ollama', gpu, cur);
        if (!m) continue;
        nextModel = m.model;
        nextProfile = m.profile;
      } else if (nextMode === 'llamacpp') {
        let cur = report;
        if (!cur.llamaCpp.installed) {
          if (!(await confirm('llama.cpp is not installed. Install llama.cpp now?', true))) continue;
          prepareStreamScreen('Installing llama.cpp');
          const bin = await installLlamaCpp();
          if (!bin) continue;
          cur = await detectEnvironment(appRoot);
          nextLlamaBin = cur.llamaCpp.bin ?? bin;
        }
        const m = await chooseModel('llamacpp', gpu, cur);
        if (!m) continue;
        nextModel = m.model;
        nextProfile = m.profile;
      } else if (nextMode === 'docker') {
        let cur = report;
        if (!cur.docker.installed) {
          if (!(await confirm('Docker is not installed. Install Docker now?', true))) continue;
          prepareStreamScreen('Installing Docker');
          if (!(await installDocker())) continue;
          cur = await detectEnvironment(appRoot);
        }
        if (!cur.docker.running) {
          await confirm(dockerStatusHint(cur.docker), true);
          continue;
        }
        const wantGguf = await confirm('Mount a GGUF model in Docker? (No = Stub mode)', true);
        if (wantGguf) {
          const m = await chooseModel('llamacpp', false, cur);
          if (!m) continue;
          nextModel = m.model;
          nextProfile = m.profile;
        }
      }

      writeAclConfig({
        envPath: report.envFile.path,
        provider: nextMode,
        gpu: nextMode === 'stub' || nextMode === 'docker' ? false : gpu,
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextLlamaBin ? { llamaServerBin: nextLlamaBin } : {}),
        ...(nextProfile ? { profile: nextProfile } : {}),
        defaultNetwork: net,
      });
      continue;
    }

    if (picked === 'network') {
      const nextNet = await select<'sepolia' | 'anvil'>('Choose default Ethereum network:', [
        { value: 'sepolia', label: 'Sepolia testnet', badge: 'MetaMask', badgeTone: 'ok' },
        {
          value: 'anvil',
          label: 'Anvil (local test chain)',
          badge: mode === 'docker' ? 'bundled in Docker' : report.foundry.installed ? 'Foundry installed' : 'Foundry not installed',
          badgeTone: mode === 'docker' || report.foundry.installed ? 'ok' : 'warn',
        },
      ]);
      if (mode !== 'docker' && nextNet === 'anvil' && !report.foundry.installed) {
        if (!(await confirm('Foundry (anvil) is not installed. Install Foundry now?', true))) continue;
        prepareStreamScreen('Installing Foundry');
        if (!(await installFoundry())) {
          await confirm('Foundry installation failed. Press Enter to continue.', true);
          continue;
        }
      }
      writeAclConfig({
        envPath: report.envFile.path,
        provider: mode,
        gpu,
        ...(curModel ? { model: curModel } : {}),
        ...(v.ACL_LLAMA_SERVER ? { llamaServerBin: v.ACL_LLAMA_SERVER } : {}),
        ...(v.ACL_MODEL_PROFILE ? { profile: v.ACL_MODEL_PROFILE } : {}),
        defaultNetwork: nextNet,
      });
      continue;
    }

    if (picked === 'tor') {
      if (!report.tor.installed) {
        if (await confirm('Tor is not installed. Install Tor now?', true)) {
          prepareStreamScreen('Installing Tor');
          await installTor();
        }
      } else {
        await select(
          'Tor is installed. Enable or disable Tor routing anytime in the Web UI Settings tab.',
          [{ value: 'ok', label: '← Back to Settings' }],
        );
      }
    }
  }
}

export async function runMainMenu(appRoot: string): Promise<void> {
  for (;;) {
    const report = await detectEnvironment(appRoot);
    const v = report.envFile.values;
    const mode = (
      v.ACL_RUN_MODE === 'docker'
        ? 'docker'
        : v.ACL_RUN_MODE === 'stub'
          ? 'stub'
          : v.ACL_LLM_PROVIDER === 'ollama'
            ? 'ollama'
            : 'llamacpp'
    ) as 'ollama' | 'llamacpp' | 'stub' | 'docker';
    const net = (v.ACL_DEFAULT_NETWORK === 'anvil' ? 'anvil' : 'sepolia') as 'sepolia' | 'anvil';
    const gpuLabel = v.ACL_LLAMA_GPU === 'on' ? 'GPU' : 'CPU';
    const modelLabel = mode === 'stub' ? 'stub' : mode === 'ollama' ? (v.ACL_LLM_MODEL ?? 'ollama') : basename(v.ACL_LLAMA_MODEL ?? 'stub');
    const summary = mode === 'docker' ? `${net} · docker (${modelLabel})` : `${net} · ${mode}${mode === 'stub' ? '' : ` (${modelLabel}, ${gpuLabel})`}`;
    const gitSuffix = report.git.hasLocalChanges ? ` · ${report.git.branch ?? 'HEAD'}` : '';

    setStepContext({ subtitle: `Current setup: ${summary}${gitSuffix}` });
    const action = await select<string>('What would you like to do?', [
      ...(report.docker.containerRunning
        ? [{ value: 'docker-manage', label: 'Manage running Docker container (mp2-acl)', badge: 'running', badgeTone: 'ok' as const, hint: 'Open UI, view logs, rebuild or stop' }]
        : []),
      { value: 'start-open', label: `Start Heimdall (${summary})`, badge: 'recommended', badgeTone: 'ok', hint: mode === 'docker' ? 'Starts container in background & opens browser' : 'Starts model, gateway, web UI & opens browser' },
      { value: 'start-other', label: `Start on ${net === 'sepolia' ? 'Anvil (local test chain)' : 'Sepolia testnet'}`, hint: 'Override default network for this run' },
      ...(mode !== 'docker' && !report.docker.containerRunning
        ? [{ value: 'docker-manage', label: 'Run via Docker container (background)', badge: report.docker.running ? 'ready' : 'docker', badgeTone: (report.docker.running ? 'ok' : 'dim') as 'ok' | 'dim', hint: 'Runs all-in-one container while you stay in this CLI' }]
        : []),
      { value: 'settings', label: 'Settings', hint: 'Change compute, model, runtime, network or Tor' },
      { value: 'doctor', label: 'Check environment (Doctor)', hint: 'Inspect installed tools & hardware' },
      { value: 'exit', label: 'Exit' },
    ]);

    if (action === 'exit') return;
    if (action === 'doctor') {
      await runDoctorScreen(appRoot, true);
      continue;
    }
    if (action === 'settings') {
      await runSettingsMenu(appRoot);
      continue;
    }
    if (action === 'docker-manage') {
      if (!report.docker.installed) {
        const yes = await confirm('Docker is not installed. Install Docker now?', true);
        if (!yes) continue;
        prepareStreamScreen('Installing Docker');
        await installDocker();
        continue;
      }
      if (!report.docker.running) {
        await confirm(dockerStatusHint(report.docker), true);
        continue;
      }
      await runDockerControlMenu(appRoot, report.docker.bin ?? 'docker', net, v.ACL_LLAMA_MODEL);
      continue;
    }

    const chosenNet = action === 'start-other' ? (net === 'sepolia' ? 'anvil' : 'sepolia') : net;
    await confirmBranchIfAhead(report);

    if (mode !== 'docker' && chosenNet === 'anvil' && !report.foundry.installed) {
      const yes = await confirm('Foundry (anvil) is not installed. Install Foundry automatically now?', true);
      if (!yes) continue;
      prepareStreamScreen('Installing Foundry');
      if (!(await installFoundry())) {
        await confirm('Foundry installation failed. Press Enter to continue.', true);
        continue;
      }
    }

    if (mode === 'docker') {
      if (!report.docker.running) {
        await confirm(dockerStatusHint(report.docker), true);
        continue;
      }
      const dockerBin = report.docker.bin ?? 'docker';
      prepareStreamScreen('Starting Heimdall Container', `${chosenNet} · background`);
      const { url } = await startDockerBackground({
        appRoot,
        dockerBin,
        network: chosenNet,
        ...(v.ACL_LLAMA_MODEL ? { modelPath: v.ACL_LLAMA_MODEL } : {}),
      });
      if (url) openUrlInBrowser(url);
      await runDockerControlMenu(appRoot, dockerBin, chosenNet, v.ACL_LLAMA_MODEL);
      continue;
    }

    prepareStreamScreen('Starting Heimdall', `${chosenNet} · ${mode}${mode === 'stub' ? '' : ` · ${modelLabel}`}`);
    await launchApp({
      appRoot,
      network: chosenNet,
      mode,
      ...(v.ACL_MODEL_PROFILE ? { profile: v.ACL_MODEL_PROFILE } : {}),
      openBrowser: true,
    });
    return;
  }
}
