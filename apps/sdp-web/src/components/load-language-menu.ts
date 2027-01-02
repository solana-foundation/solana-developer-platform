/** The language menu's code, apart from the page: most visitors never open it. */
export const loadLanguageMenu = () => import("./language-menu").then((menu) => menu.LanguageMenu);
