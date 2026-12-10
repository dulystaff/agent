import { useEffect, useRef, type ReactNode } from 'react';
import { ApiError } from '../api';

// A modal dialog that sits at the bottom of a phone and in the middle of a wide screen. Escape and a click on the backdrop ask
// the owner of the sheet to close it. The browser keeps focus inside; this moves it in on open and back to the opener on close.
export function Sheet({ labelledBy, onClose, children, footer }: { labelledBy: string; onClose(): void; children: ReactNode; footer?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressedInside = useRef(false);
  useEffect(() => {
    const d = dialog.current!;
    const opener = document.activeElement;
    d.showModal();
    d.focus();
    return () => {
      if (d.open) d.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog
      ref={dialog} className="sheet" tabIndex={-1} aria-labelledby={labelledBy}
      onCancel={(e) => { e.preventDefault(); onClose(); }} // the owner unmounts the sheet; the browser must not close it first
      onMouseDown={(e) => { pressedInside.current = e.target !== e.currentTarget; }}
      // A click whose target is the dialog itself is a click on the backdrop, unless a selection began inside and ended outside.
      onClick={(e) => { if (e.target === e.currentTarget && !pressedInside.current) onClose(); pressedInside.current = false; }}
    >
      <div className="sheet-body">{children}</div>
      {footer && <footer className="sheet-foot">{footer}</footer>}
    </dialog>
  );
}

// One plain line for a call that failed. When the server (or Cloudflare) answered no, nothing happened, so say what did not:
// "The site is locked down. The task was not stopped." With no answer or a server error the call may have run before the
// answer was lost, so claim nothing and send the owner to Today.
export function failed(error: unknown, notDone: string): string {
  const e = error instanceof ApiError ? error : undefined;
  const cause =
    e?.status === 423 ? 'The site is locked down.'
    : e?.status === 422 ? 'Your passkey was not accepted.'
    : e?.kind === 'down' ? 'The machine does not answer.'
    : e?.kind === 'signed-out' ? 'You are signed out.'
    : 'Something went wrong.';
  const refused = e?.kind === 'refused' || e?.kind === 'signed-out' || e?.kind === 'access';
  return `${cause} ${refused ? notDone : 'Check Today before you try again.'}`;
}
