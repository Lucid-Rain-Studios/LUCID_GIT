// Build-only read overlay. The pinned upstream checkout stays clean.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const root = path.resolve(__dirname, '..')
const source = fs.readFileSync(path.join(root, 'third_party/UAssetAPI/UAssetAPI/PropertyTypes/Objects/TextPropertyData.cs'), 'utf8').replace(/\r\n/g, '\n')
if (crypto.createHash('sha256').update(source).digest('hex') !== 'c3a6bfa18455b18404cc6631cbfff0bb91d0751b42e64a8372c75fd398c68e0f') throw new Error('Pinned TextPropertyData source changed; reader overlay requires review.')
const original = '                    CultureInvariantString = reader.ReadFString(); // SourceString\n                    break;'
if (source.split(original).length !== 2) throw new Error('Text reader overlay anchor is ambiguous.')
const patched = source.replace(original, '                    CultureInvariantString = reader.ReadFString(); // SourceString\n                    // Lucid Git read overlay: UE5.8 editor localization developer notes.\n                    if (!reader.Asset.IsFilterEditorOnly && (int)reader.Asset.GetCustomVersion<FFortniteMainBranchObjectVersion>() >= 260) reader.ReadFString();\n                    break;')
const file = path.join(root, '.blueprint-build/UAssetAPI/TextPropertyData.Reader.cs')
fs.mkdirSync(path.dirname(file), { recursive: true })
if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== patched) fs.writeFileSync(file, patched)

function overlay(relative, digest, patch) {
  const original = fs.readFileSync(path.join(root, 'third_party/UAssetAPI/UAssetAPI', relative), 'utf8').replace(/\r\n/g, '\n')
  if (crypto.createHash('sha256').update(original).digest('hex') !== digest) throw new Error('Pinned ' + relative + ' changed; localization overlay requires review.')
  const target = path.join(root, '.blueprint-build/UAssetAPI', path.basename(relative, '.cs') + '.Reader.cs')
  const result = patch(original)
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== result) fs.writeFileSync(target, result)
}
overlay('AssetBinaryReader.cs', 'f4cb201e36d5f68caec704df7ce9064685e1d5475eb4d188cb85a3a26c1f9632', source => {
  const start = source.indexOf('    public FLocMetadataObject ReadLocMetadataObject()')
  const end = source.indexOf('    /*', start)
  if (start < 0 || end < 0) throw new Error('Localization reader overlay anchor missing.')
  // Real packages hold strings over 1 MB (import data, embedded sources). Bound them by the file instead.
  const limit = 'if (length > MainSerializer.MaxSerializedArrayLength) throw'
  if (!source.includes(limit)) throw new Error('String limit overlay anchor missing.')
  const bounded = text => text.replace(limit, 'if (length > BaseStream.Length - BaseStream.Position) throw new EndOfStreamException($"Invalid FString length: {length}"); if (length < -MainSerializer.MaxSerializedArrayLength) throw')
  return bounded(source.slice(0, start) + fs.readFileSync(path.join(root, 'tools/BlueprintExtractor/LocalizationMetadataReader.txt'), 'utf8') + '\n\n' + source.slice(end))
})
overlay('UnrealTypes/FLocMetadataObject.cs', '7e46546b3c70e939fb4ce454e3b0d753f07c929b0021c53da19d0306f2e747b2', source => source.replace('// TODO:', '[JsonProperty] public string Name;\n            [JsonProperty] public ELocMetadataType Type;\n            [JsonProperty] public object Value;'))
overlay('UAsset.cs', '63915f3df2f75d1ccefe845e3a570a4483cded93ce5ea0e6a21d82d13a6be3a0', source => source.replace('                        var infoMetaData = reader.ReadLocMetadataObject();', `                        // Gatherable text contexts gained editor developer notes in UE5.8.
                        if (!IsFilterEditorOnly && (int)GetCustomVersion<FFortniteMainBranchObjectVersion>() >= 260) reader.ReadFString();
                        var infoMetaData = reader.ReadLocMetadataObject();`))
overlay('ExportTypes/StringTableExport.cs', '890eac71b35297ac8fe6ab20f3cc58f45f085d0c755d1a55c0eb42a21f78a48e', source => {
  source = source.replace('public FStringTable Table;', `public FStringTable Table;
        public System.Collections.Generic.Dictionary<string, string> DevNotes = new();
        public System.Collections.Generic.Dictionary<string, System.Collections.Generic.Dictionary<string, string>> Metadata = new();`)
  const start = source.indexOf('        public override void Read(')
  const end = source.indexOf('        public override void Write(', start)
  if (start < 0 || end < 0) throw new Error('String table overlay anchor missing.')
  return source.slice(0, start) + fs.readFileSync(path.join(root, 'tools/BlueprintExtractor/StringTableReader.txt'), 'utf8') + '\n\n' + source.slice(end)
})
