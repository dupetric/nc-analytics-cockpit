export type Theme = "dark" | "light";

/** localStorage key of the viewer's light/dark choice (dark is the default) */
export const THEME_KEY = "cockpit-theme";

/** Runs in <head> before the first paint, so a light-mode viewer never sees a dark flash. */
export const THEME_INIT_SCRIPT = `try{var t=localStorage.getItem("${THEME_KEY}");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t;}catch(e){}`;
