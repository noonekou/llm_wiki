export type HostedTheme = "light" | "dark" | "system"

const THEME_STORAGE_KEY = "llm-wiki-hosted-theme"

let mediaQuery: MediaQueryList | null = null
let listenerInstalled = false

function prefersDarkMode(): boolean {
  return window.matchMedia("(prefers-color-scheme: dark)").matches
}

function resolveTheme(theme: HostedTheme): "light" | "dark" {
  if (theme === "system") {
    return prefersDarkMode() ? "dark" : "light"
  }
  return theme
}

export function readHostedThemePreference(): HostedTheme {
  if (typeof window === "undefined") {
    return "system"
  }
  const savedTheme = window.localStorage.getItem(THEME_STORAGE_KEY)
  if (savedTheme === "light" || savedTheme === "dark" || savedTheme === "system") {
    return savedTheme
  }
  return "system"
}

export function applyHostedTheme(theme: HostedTheme): void {
  const root = document.documentElement
  const resolved = resolveTheme(theme)
  root.classList.remove("light", "dark")
  root.classList.add(resolved)
  root.dataset.theme = theme
}

export function saveHostedThemePreference(theme: HostedTheme): void {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  }
  applyHostedTheme(theme)
}

export function watchHostedSystemTheme(): void {
  if (listenerInstalled) {
    return
  }
  mediaQuery = window.matchMedia("(prefers-color-scheme: dark)")
  mediaQuery.addEventListener("change", () => {
    if (document.documentElement.dataset.theme === "system") {
      applyHostedTheme("system")
    }
  })
  listenerInstalled = true
}

export function initializeHostedTheme(): HostedTheme {
  const theme = readHostedThemePreference()
  applyHostedTheme(theme)
  watchHostedSystemTheme()
  return theme
}
