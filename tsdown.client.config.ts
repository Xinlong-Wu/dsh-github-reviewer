import { defineConfig } from 'tsdown'

const id = 'dsh-github-reviewer'
const externals = ['react', 'react/jsx-runtime']

export default defineConfig({
  name: `${id}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  tsconfig: 'tsconfig.client.json',
  dts: false,
  sourcemap: true,
  clean: false,
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  deps: {
    neverBundle: externals,
    alwaysBundle: (specifier: string) => externals.includes(specifier) ? undefined : true,
    onlyBundle: ['immer', 'zod', '@deepseek-ai/dsh-typert-protocol'],
  },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
})
