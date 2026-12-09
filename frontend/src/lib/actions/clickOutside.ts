export function clickOutside(node: HTMLElement, callback: () => void) {
    const handleClick = (event: MouseEvent) => {
        if (!node.contains(event.target as Node)) {
            callback();
        }
    };
    const handleKeydown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
            callback();
        }
    };
    document.addEventListener("click", handleClick, true);
    document.addEventListener("keydown", handleKeydown);
    return {
        destroy() {
            document.removeEventListener("click", handleClick, true);
            document.removeEventListener("keydown", handleKeydown);
        },
    };
}
