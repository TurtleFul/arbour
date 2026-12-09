import type { Attachment } from "svelte/attachments";

const previousFocusMap = new WeakMap<HTMLDialogElement, HTMLElement | null>();

/**
 * Svelte 5.29+ attachment that syncs a `<dialog>` element's modal state
 * (`showModal()` / `close()`) with a reactive boolean, guarding `.open`
 * to avoid `InvalidStateError` and restoring focus to the triggering
 * element when the dialog closes.
 */
export function modal(open: boolean): Attachment<HTMLDialogElement> {
    return (dialog) => {
        if (open) {
            if (!dialog.open) {
                const active = document.activeElement;
                previousFocusMap.set(dialog, active instanceof HTMLElement ? active : null);
                const restoreFocus = () => {
                    const prev = previousFocusMap.get(dialog);
                    previousFocusMap.delete(dialog);
                    if (prev && prev.isConnected) {
                        prev.focus();
                    }
                };
                dialog.addEventListener("close", restoreFocus, { once: true });
                dialog.showModal();
            }
        } else if (dialog.open) {
            dialog.close();
        }
    };
}
