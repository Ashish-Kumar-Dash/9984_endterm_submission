import { Fragment } from 'react';

/** A small pixel pickaxe (our own 10 x 9 sprite): steel head, wooden handle. Drawn as a grid of squares. */
const PICKAXE = [
  '..SSSS....',
  '.D....SS..',
  '......WSS.',
  '.....W..S.',
  '....B...S.',
  '...W....D.',
  '..B.......',
  '.W........',
  'B.........',
];
const PIXEL: Record<string, string> = { S: '#aeb6ba', D: '#6b7378', W: '#9b6a3c', B: '#6e4524' };

function Pickaxe() {
  return (
    <span className="chain-pick" aria-hidden>
      <span className="chain-pick-swing">
        {PICKAXE.flatMap((row, y) => [...row].map((c, x) => <span key={`${x}-${y}`} style={c === '.' ? undefined : { background: PIXEL[c] }} />))}
      </span>
    </span>
  );
}

/** The cubes, links and pickaxe (styles.css `.chain`). Decorative: whoever shows it also says what is loading. */
function Chain() {
  const items = [0, 1, 2, 3];
  return (
    <span className="chain" aria-hidden>
      <Pickaxe />
      {items.map((i) => (
        <Fragment key={i}>
          <span className="chain-cube" style={{ '--i': i * 2 } as React.CSSProperties}><span className="chain-box"><i /><i /><i /><i /><i /><i /></span></span>
          {i < items.length - 1 && <span className="chain-link" style={{ '--i': i * 2 + 1 } as React.CSSProperties} />}
        </Fragment>
      ))}
    </span>
  );
}

/** Grey isometric blocks linked one after another, simulating a chain while something is in progress. */
export function ChainLoader({ label }: { label: string }) {
  return (
    <div role="status" className="flex max-w-sm flex-col items-center gap-5 text-center">
      <Chain />
      <p className="text-sm text-ink-2">{label}</p>
    </div>
  );
}

/**
 * The same chain, shrunk to sit beside a button or a line of text. `zoom` scales it whole, so the pickaxe's
 * pixel offsets (styles.css) stay lined up with the cubes. The text beside it says what is loading.
 */
export function MiniChain({ scale = 0.5 }: { scale?: number }) {
  return <span className="inline-flex shrink-0 items-center" style={{ zoom: scale }} aria-hidden><Chain /></span>;
}
