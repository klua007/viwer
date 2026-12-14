import { RELEASE_CHANNELS } from '../constants.js'
import { remoteBranchRefspec } from '../utils/git.js'
import { compareSemver } from '../utils/semver.js'

/** Resolve apenas canais conhecidos; não usa refs locais obsoletos. */
export function getReleaseChannel(name = 'stable') {
  const key = String(name).trim().toLowerCase()
  if (!Object.hasOwn(RELEASE_CHANNELS, key)) throw new Error('Canal de atualização desconhecido.')
  const channel = RELEASE_CHANNELS[key]
  if (!channel.active) throw new Error(`Canal ${key} ainda não publicado.`)
  return channel
}

/** git é injetado para testes. Só recua se a branch/pacote não existe. */
export function resolveRelease(channel, git) {
  for (const branch of [channel.branch, channel.fallbackBranch].filter(Boolean)) {
    try {
      git(['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`])
    } catch (error) {
      if (error.status === 2) continue
      throw error
    }
    const shallow = String(git(['rev-parse', '--is-shallow-repository'])).trim() === 'true'
    git(['fetch', ...(shallow ? ['--unshallow'] : []), 'origin', remoteBranchRefspec(branch)])
    const ref = `refs/remotes/origin/${branch}`
    const files = String(git(['ls-tree', '--name-only', ref])).split(/\r?\n/)
    if (!files.includes('package.json')) continue
    const pkg = JSON.parse(git(['show', `${ref}:package.json`]))
    if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(pkg.version)) {
      throw new Error('Versão estável remota inválida.')
    }
    return { branch, ref, version: pkg.version }
  }
  throw new Error('Nenhuma branch publicada contém package.json.')
}

/** Considera hotfixes sem alteração de versão apenas quando o remoto é descendente. */
export function decideReleaseUpdate({ installedVersion, remoteVersion, force = false, currentCommit, remoteRef, git }) {
  const cmp = compareSemver(remoteVersion, installedVersion)
  if (cmp < 0 && !force) return 'up-to-date'
  const remoteCommit = String(git(['rev-parse', remoteRef])).trim()
  if (remoteCommit === currentCommit) return 'up-to-date'
  if (cmp !== 0 || force) return 'apply'
  try {
    git(['merge-base', '--is-ancestor', currentCommit, remoteCommit])
    return 'apply'
  } catch (error) {
    if (error.status !== 1) throw error
  }
  try {
    git(['merge-base', '--is-ancestor', remoteCommit, currentCommit])
    return 'up-to-date'
  } catch (error) {
    if (error.status !== 1) throw error
    throw new Error('Histórico divergente; atualização automática recusada.')
  }
}
