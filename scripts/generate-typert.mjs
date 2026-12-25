import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FaceModelEmitter, WorkspaceAnalyzer, writePackageArtifacts } from '@deepseek-ai/dsh-typert-generator'

// The generator recognizes Remote decorators by their owning workspace project,
// not by spelling. Stage the installed protocol's *actual* sources as a project;
// don't maintain a surrogate declaration of Harness's wire or decorator API.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageName = 'dsh-github-reviewer'
const protocol = '@deepseek-ai/dsh-typert-protocol'
const protocolRoot = dirname(fileURLToPath(import.meta.resolve(`${protocol}/package.json`)))
const temporary = await mkdtemp(join(tmpdir(), 'dsh-github-reviewer-typert-'))
const reviewer = join(temporary, 'packages', packageName)
const sdk = join(temporary, 'packages', 'protocol')

try {
  for (const [source, project] of [[root, reviewer], [protocolRoot, sdk]]) {
    await mkdir(project, { recursive: true })
    await cp(join(source, 'src'), join(project, 'src'), { recursive: true })
    await cp(join(source, 'package.json'), join(project, 'package.json'))
  }
  await cp(join(root, 'tsconfig.json'), join(reviewer, 'tsconfig.json'))
  await symlink(join(root, 'node_modules'), join(temporary, 'node_modules'), 'dir')
  const options = {
    target: 'ES2022', lib: ['ES2023', 'DOM'], module: 'NodeNext', moduleResolution: 'NodeNext',
    strict: true, skipLibCheck: true, types: ['node'], allowImportingTsExtensions: true, noEmit: true,
  }
  await writeFile(join(sdk, 'tsconfig.json'), JSON.stringify({ compilerOptions: options, include: ['src'] }))
  await writeFile(join(temporary, 'tsconfig.host.json'), JSON.stringify({
    compilerOptions: { ...options, paths: { [protocol]: ['./packages/protocol/src/index.ts'] } },
    files: [], references: [{ path: `./packages/${packageName}` }, { path: './packages/protocol' }],
  }))

  // Analyze our public API only. The SDK project supplies symbol identity, not
  // a second artifact (its resource map has augmentations throughout Harness).
  const { faces: [host] } = new WorkspaceAnalyzer({ root: temporary, packages: [packageName], faces: ['host'] }).analyze()
  const artifact = new FaceModelEmitter(host).emit(packageName)
  if (!artifact?.remote) throw new Error(`missing Remote Typert artifact for ${packageName}`)
  for (const method of ['status', 'repositories']) {
    if (!artifact.remote.dts.includes(`'githubReviewerCatalog/${method}'`)) throw new Error(`missing Remote method ${method}`)
  }
  writePackageArtifacts(root, [artifact])
} finally {
  await rm(temporary, { recursive: true, force: true })
}
