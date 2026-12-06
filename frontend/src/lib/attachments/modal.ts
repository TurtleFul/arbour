import type { Attachment } from "svelte/attachments";

/**
 * Svelte 5.29+ attachment that syncs a `<dialog>` element's modal state
 * (`showModal()` / `close()`) with a reactive boolean, guarding `.open`
 * to avoid `InvalidStateError`.
 */
export function modal(open: boolean): Attachment<HTMLDialogElement> {
    return (dialog) => {
        if (open) {
            if (!dialog.open) {
                dialog.showModal();
            }
        } else if (dialog.open) {
            dialog.close();
        }
    };
}
