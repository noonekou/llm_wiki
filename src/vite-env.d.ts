/// <reference types="vite/client" />

/** App version injected by Vite's `define` from package.json. */
declare const __APP_VERSION__: string

interface ImportMetaEnv {
  readonly VITE_LLM_WIKI_SERVER_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
