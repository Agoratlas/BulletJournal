import type { ArtifactRecord, TypeCatalog, TypeCompatibility } from './types'

// The installed backend catalog owns dataset ancestry. Never infer provider
// relationships from class names or treat object/DataFrame as dataset ancestors.
export function typeCompatibility(source: string, target: string, catalog?: TypeCatalog): TypeCompatibility {
  const known = catalog?.find((entry) => entry.id === source)?.compatibility[target]
  if (known) return known
  return source === target ? 'guaranteed' : 'incompatible'
}

export function typesCompatible(source: string, target: string, catalog?: TypeCatalog): boolean {
  return typeCompatibility(source, target, catalog) !== 'incompatible'
}

export function conditionalConnectionNotice(source: string, target: string, catalog?: TypeCatalog): string | null {
  return typeCompatibility(source, target, catalog) === 'conditional'
    ? `You are connecting a generic \`${source}\` artifact to an input that expects its subclass \`${target}\`. Be aware that runtime checks will prevent execution if the actual artifact is not compatible with \`${target}\`.`
    : null
}

export function isTabularArtifact(artifact: ArtifactRecord, catalog?: TypeCatalog): boolean {
  return artifact.capabilities?.includes('tabular')
    || artifact.tabular === true
    || (artifact.preview?.kind === 'dataframe' && artifact.preview.tabular === true)
    || Boolean(artifact.data_type && catalog?.find((entry) => entry.id === artifact.data_type)?.tabular)
    || artifact.data_type === 'pandas.DataFrame'
}
