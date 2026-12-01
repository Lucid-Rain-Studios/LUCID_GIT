export interface LocalizationEntry {
  namespace: string
  key: string
  source?: string
  translation?: string
  location?: string
  sourceHash?: string
  notes?: string
  metadata?: Record<string, string>
}

export interface LocalizationDocument {
  format: 'manifest' | 'archive' | 'locres' | 'stringtable'
  version: number
  entries: LocalizationEntry[]
}

export const isLocalizationFile = (file: string) => /\.(manifest|archive|locres)$/i.test(file)
