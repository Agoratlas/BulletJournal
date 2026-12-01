import type { TypeCatalog } from './types'

export const TYPE_COLORS: Record<string, string> = {
  int: '#facc15',
  float: '#facc15',
  bool: '#5eead4',
  str: '#818cf8',
  list: '#f472b6',
  dict: '#c084fc',
  file: '#f87171',
  object: '#cbd5e1',
  Dataset: '#4ade80',
  'pandas.DataFrame': '#009dff',
  'pandas.Series': '#94a3b8',
  'networkx.Graph': '#a78bfa',
  'networkx.DiGraph': '#a78bfa',
}

export function typeColor(dataType: string, catalog?: TypeCatalog): string {
  // Semantic dataset types are registered by the backend, not inferred from
  // provider-specific names or tabular capabilities.
  if (dataType === 'Dataset' || catalog?.find((entry) => entry.id === dataType)?.ancestors.includes('Dataset')) {
    return TYPE_COLORS.Dataset
  }
  return TYPE_COLORS[dataType] ?? TYPE_COLORS.object
}
