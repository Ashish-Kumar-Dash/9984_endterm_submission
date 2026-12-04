import { homedir } from 'node:os';
import { join } from 'node:path';

export interface CuratedModel {
  id: string;
  label: string;
  sizeLabel: string;
  minRamGb: number;
  recommendedFor: 'both' | 'cpu' | 'gpu';
  profile: 'qwen3-4b-2507' | 'qwen3-1.7b' | 'default';
  ollamaTag: string;
  ggufFile: string;
  ggufUrl: string;
  note: string;
}

export const CURATED_MODELS: readonly CuratedModel[] = [
  {
    id: 'qwen3-4b-2507',
    label: 'Qwen3 4B Instruct 2507 (Q4_K_M)',
    sizeLabel: '2.33 GB',
    minRamGb: 6,
    recommendedFor: 'both',
    profile: 'qwen3-4b-2507',
    ollamaTag: 'qwen3:4b-instruct-2507-q4_K_M',
    ggufFile: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
    ggufUrl: 'https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
    note: 'Best tested planner on CPU & GPU (tuned profile)',
  },
  {
    id: 'qwen3-1.7b',
    label: 'Qwen3 1.7B (Q4_K_M)',
    sizeLabel: '1.1 GB',
    minRamGb: 4,
    recommendedFor: 'cpu',
    profile: 'qwen3-1.7b',
    ollamaTag: 'qwen3:1.7b',
    ggufFile: 'Qwen3-1.7B-Q4_K_M.gguf',
    ggufUrl: 'https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf',
    note: 'Faster on low-RAM / CPU-only laptops (tuned profile)',
  },
  {
    id: 'qwen3-8b',
    label: 'Qwen3 8B (Q4_K_M)',
    sizeLabel: '5.0 GB',
    minRamGb: 10,
    recommendedFor: 'gpu',
    profile: 'default',
    ollamaTag: 'qwen3:8b',
    ggufFile: 'Qwen3-8B-Q4_K_M.gguf',
    ggufUrl: 'https://huggingface.co/unsloth/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf',
    note: 'Stronger reasoning for 8 GB+ GPUs',
  },
  {
    id: 'qwen2.5-7b',
    label: 'Qwen2.5 7B Instruct (Q4_K_M)',
    sizeLabel: '4.7 GB',
    minRamGb: 10,
    recommendedFor: 'gpu',
    profile: 'default',
    ollamaTag: 'qwen2.5:7b-instruct-q4_K_M',
    ggufFile: 'Qwen2.5-7B-Instruct-Q4_K_M.gguf',
    ggufUrl: 'https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF/resolve/main/Qwen2.5-7B-Instruct-Q4_K_M.gguf',
    note: 'Reliable JSON tool-calling fallback',
  },
];

export const aclHome = (): string => join(homedir(), '.acl');
export const modelsDir = (): string => join(aclHome(), 'models');
export const binDir = (): string => join(aclHome(), 'bin');
export const homeEnvPath = (): string => join(aclHome(), '.env');

/** Linux x64 pinned llama.cpp release (matches source/Dockerfile). */
export const LLAMA_CPP_LINUX_X64 = {
  version: 'b12774',
  url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12774/llama-b12774-bin-ubuntu-x64.tar.gz',
  sha256: 'ab5837cca2317cfb7ecb5f85b550934e7355cd9df74cdde6e106581457034dbb',
};
