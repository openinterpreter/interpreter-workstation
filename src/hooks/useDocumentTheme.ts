import { useEffect, useState, type RefObject } from "react";

export type DocumentTheme = "light" | "dark";

const INTERFACE_PROTOCOL = "interpreter-interface-v1";

export function readDocumentTheme(): DocumentTheme {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root.classList.contains("dark") || root.dataset.theme === "dark") {
      return "dark";
    }
    if (root.classList.contains("light") || root.dataset.theme === "light") {
      return "light";
    }
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

/**
 * Tracks Workstation's active document theme so embedded Interfaces match
 * light/dark mode transitions without reloading.
 */
export function useDocumentTheme(): DocumentTheme {
  const [theme, setTheme] = useState<DocumentTheme>(readDocumentTheme);

  useEffect(() => {
    const sync = () => setTheme(readDocumentTheme());
    sync();

    const observer = typeof MutationObserver !== "undefined"
      ? new MutationObserver(sync)
      : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });

    const media = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;
    media?.addEventListener?.("change", sync);

    return () => {
      observer?.disconnect();
      media?.removeEventListener?.("change", sync);
    };
  }, []);

  return theme;
}

/**
 * Broadcasts host theme changes to a rendered SimpleInterface iframe over the
 * interpreter-interface-v1 postMessage protocol.
 */
export function useInterfaceThemeSync(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  theme: DocumentTheme,
): void {
  useEffect(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { protocol: INTERFACE_PROTOCOL, type: "host-theme-changed", theme },
      "*",
    );
  }, [iframeRef, theme]);
}
