using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using Newtonsoft.Json.Linq;
using UAssetAPI;
using UAssetAPI.ExportTypes;
using UAssetAPI.PropertyTypes.Objects;
using UAssetAPI.PropertyTypes.Structs;
using UAssetAPI.UnrealTypes;

/// <summary>Project folders that package paths such as /Game/Rocks/SM_Rock resolve to.</summary>
sealed class PackageFolders(Dictionary<string, string> mounts, Dictionary<string, string?>? replaced = null)
{
    /// <summary>Files to read from elsewhere, such as an earlier revision. An empty entry means the file did not exist.</summary>
    readonly Dictionary<string, string?> replacements = (replaced ?? []).ToDictionary(item => Path.GetFullPath(item.Key), item => item.Value, StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, string> origins = new(StringComparer.OrdinalIgnoreCase);
    const int MaxRedirector = 16 * 1024;
    readonly Dictionary<string, string> folders = mounts.ToDictionary(item => item.Key, item => Path.TrimEndingDirectorySeparator(Path.GetFullPath(item.Value)) + Path.DirectorySeparatorChar, StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, string?> located = new();

    /// <summary>File of a package. Assets that were moved leave a redirector behind, which is followed.</summary>
    public string? Locate(string package) => located.GetOrAdd(package, start =>
    {
        for (var hops = 0; hops < 8; hops++)
        {
            if (Find(start) is not { } file || new FileInfo(file).Length > MaxRedirector) return Find(start);
            if (Redirected(file) is not { } target) return file;
            start = target;
        }
        return null;
    });

    /// <summary>Package name of a file below one of the folders.</summary>
    public string? PackageOf(string file) => folders.Where(item => file.StartsWith(item.Value, StringComparison.OrdinalIgnoreCase)).OrderByDescending(item => item.Value.Length)
        .Select(item => item.Key + Path.ChangeExtension(file[item.Value.Length..], null).Replace('\\', '/')).FirstOrDefault();

    string? Find(string package)
    {
        var end = package.IndexOf('/', 1);
        if (end < 0 || !folders.TryGetValue(package[..(end + 1)], out var folder)) return null;
        var file = Path.GetFullPath(folder + package[(end + 1)..] + ".uasset");
        if (!file.StartsWith(folder, StringComparison.OrdinalIgnoreCase)) return null;
        origins[package] = file;
        return replacements.TryGetValue(file, out var other) ? other : File.Exists(file) ? file : null;
    }

    /// <summary>Where a package is, or would be, in the project, whatever is read in its place.</summary>
    public string? Origin(string package) { Locate(package); return origins.GetValueOrDefault(package); }
    public bool Replaced(string package) => Origin(package) is { } file && replacements.ContainsKey(file);

    static string? Redirected(string file)
    {
        try
        {
            var asset = MeshReader.Open(file);
            if (!asset.Exports.Any(export => export.GetExportClassType().ToString() == "ObjectRedirector")) return null;
            return asset.Imports.Where(import => import.ClassName.ToString() != "Class" && !import.OuterIndex.IsNull()).Select(import => Package(asset, import.OuterIndex)).FirstOrDefault(target => target != null && !target.StartsWith("/Script/"));
        }
        catch (Exception) { return null; }
    }

    public static string? Package(UAsset asset, FPackageIndex? index)
    {
        for (var depth = 0; index != null && index.IsImport() && depth < 16; depth++) { var import = index.ToImport(asset); if (import.OuterIndex.IsNull()) return import.ObjectName.ToString(); index = import.OuterIndex; }
        return null;
    }
}

/// <summary>
/// An approximate surface for each material: its base color texture, or a flat color.
/// Shader graphs are followed only far enough to find what feeds Base Color.
/// </summary>
static partial class MaterialReader
{
    const int MaxEncoded = 20 * 1024 * 1024;
    sealed record Candidate(string Name, string? Texture, float[]? Color, int Distance);
    sealed record Graph(List<Candidate> BaseColor, List<Candidate> Normal);

    /// <summary>Pictures the caller has are named again, but neither read nor sent. With `detail`, also the normal map and the packed occlusion, roughness and metal map. With `files`, everything each material was read from.</summary>
    public static JObject Read(string[] packages, PackageFolders folders, int size, bool detail = false, bool files = false, HashSet<string>? held = null)
    {
        var graphs = new ConcurrentDictionary<string, Lazy<Graph?>>();
        var images = new ConcurrentDictionary<string, Lazy<(JObject? Image, bool Color)>>();
        var budget = MaxEncoded;
        (JObject? Image, bool Color) Load(string package) => images.GetOrAdd(package, key => new(() =>
        {
            if (held?.Contains(key) == true) return ([], true);
            try { return folders.Locate(key) is { } file ? Texture(file, size, detail) : (null, false); } catch (Exception) { return (null, false); }
        })).Value;
        var marks = new ConcurrentDictionary<string, Lazy<string>>();
        // Only the picture counts: saving a texture again changes its file, not what it shows.
        string Mark(string package) => marks.GetOrAdd(package, key => new(() =>
        {
            try { return folders.Locate(key) is { } file && MeshReader.Payloads(file).FirstOrDefault() is { } picture ? Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(picture)) : ""; } catch (Exception) { return ""; }
        })).Value;
        var result = new JObject[packages.Length];
        Parallel.For(0, packages.Length, new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount / 2, 1, 4) }, index =>
        {
            var item = result[index] = new JObject { ["package"] = packages[index] };
            try
            {
                var textures = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase); var colors = new Dictionary<string, float[]>(StringComparer.OrdinalIgnoreCase);
                var numbers = new Dictionary<string, float>(StringComparer.OrdinalIgnoreCase); var switches = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase); var chain = new List<string>();
                var package = packages[index]; Graph? graph = null;
                for (var depth = 0; depth < 12 && graph == null; depth++)
                {
                    chain.Add(package);
                    if (folders.Locate(package) is not { } file) { item["reason"] = "Not in this project"; break; }
                    var asset = MeshReader.Open(file, type => type.StartsWith("Material"));
                    var instance = asset.Exports.OfType<NormalExport>().FirstOrDefault(export => export.GetExportClassType().ToString().StartsWith("MaterialInstance") && export["Parent"] != null);
                    if (instance == null) { graph = graphs.GetOrAdd(package, _ => new(() => Follow(asset))).Value; break; }
                    // The nearest instance wins, so a value already seen is kept.
                    foreach (var (name, value) in Parameters(instance, "TextureParameterValues")) if (value is ObjectPropertyData texture && PackageFolders.Package(asset, texture.Value) is { } path) textures.TryAdd(name, path);
                    foreach (var (name, value) in Parameters(instance, "VectorParameterValues")) if (Color(value) is { } color) colors.TryAdd(name, color);
                    foreach (var (name, value) in Parameters(instance, "ScalarParameterValues")) if (value is FloatPropertyData number) numbers.TryAdd(name, number.Value);
                    if (instance["StaticParametersRuntime"] is StructPropertyData fixedValues && fixedValues["StaticSwitchParameters"] is ArrayPropertyData list)
                        foreach (var entry in list.Value.OfType<StructPropertyData>()) if (ParameterName(entry) is { } name && entry["Value"] is BoolPropertyData on && entry["bOverride"] is not BoolPropertyData { Value: false }) switches.TryAdd(name, on.Value);
                    if (PackageFolders.Package(asset, (instance["Parent"] as ObjectPropertyData)?.Value) is not { } parent) break;
                    package = parent;
                }
                var found = graph?.BaseColor ?? [];
                // Without a readable parent graph, parameter names are the only guide.
                var options = found.Where(entry => entry.Texture != null).Select(entry => (Path: textures.GetValueOrDefault(entry.Name) ?? entry.Texture!, Rank: Rank(entry.Name, textures.GetValueOrDefault(entry.Name) ?? entry.Texture!) * 10 - entry.Distance))
                    .Concat(textures.Select(entry => (Path: entry.Value, Rank: Rank(entry.Key, entry.Value) * 10 - 40))).Where(entry => entry.Rank > -45)
                    .OrderByDescending(entry => entry.Rank).Select(entry => entry.Path).Distinct().Take(4).ToArray();
                foreach (var path in options)
                {
                    var (image, isColor) = Load(path);
                    if (image == null || !isColor) continue;
                    item["texture"] = path; break;
                }
                if (item["texture"] == null && found.Where(entry => entry.Color != null || entry.Texture == null && colors.ContainsKey(entry.Name)).OrderBy(entry => entry.Distance).FirstOrDefault() is { } flat)
                    item["color"] = new JArray(colors.GetValueOrDefault(flat.Name) ?? flat.Color!);
                if (item["texture"] == null && item["color"] == null) item["reason"] ??= "No base color texture found";
                Settings(item, numbers, colors, switches);
                if (detail)
                {
                    // A baked normal map belongs to the mesh; others repeat with the base color.
                    if (textures.Where(entry => NormalNames().IsMatch(entry.Key + " " + Name(entry.Value)) && !LayerNames().IsMatch(entry.Key)).OrderByDescending(entry => entry.Key.Contains("baked", StringComparison.OrdinalIgnoreCase)).ThenBy(entry => entry.Key.Length)
                        .Select(entry => (Path: entry.Value, Own: entry.Key.Contains("baked", StringComparison.OrdinalIgnoreCase)))
                        .Concat((graph?.Normal ?? []).Where(entry => entry.Texture != null).OrderBy(entry => entry.Distance).Select(entry => (Path: textures.GetValueOrDefault(entry.Name) ?? entry.Texture!, Own: false)).Where(entry => NormalNames().IsMatch(Name(entry.Path))))
                        .Take(3).FirstOrDefault(entry => Load(entry.Path).Image != null) is { Path: { } bumps } normal) { item["normal"] = bumps; if (normal.Own) item["normalOwn"] = true; }
                    if (textures.Where(entry => PackedNames().IsMatch(entry.Key + " " + Name(entry.Value)) && !LayerNames().IsMatch(entry.Key)).OrderBy(entry => entry.Key.Length).Select(entry => entry.Value).Take(3).FirstOrDefault(path => Load(path).Image != null) is { } packed) item["packed"] = packed;
                }
                if (files)
                {
                    var pictures = textures.Values.Concat((graph?.BaseColor ?? []).Concat(graph?.Normal ?? []).Where(entry => entry.Name == "" || !textures.ContainsKey(entry.Name)).Select(entry => entry.Texture).OfType<string>()).Distinct().Order().ToArray();
                    item["files"] = new JArray(chain.Concat(pictures).Select(folders.Origin).OfType<string>().Distinct());
                    static string Join<T>(Dictionary<string, T> values, Func<T, string> text) => string.Join(";", values.OrderBy(entry => entry.Key, StringComparer.Ordinal).Select(entry => entry.Key + "=" + text(entry.Value)));
                    static string Number(float value) => value.ToString("R", System.Globalization.CultureInfo.InvariantCulture);
                    static string Numbers(float[]? value) => value == null ? "" : string.Join(",", value.Select(Number));
                    item["digest"] = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(string.Join("\n", string.Join(",", chain), Join(textures, value => value), Join(colors, Numbers), Join(numbers, Number), Join(switches, value => value.ToString()),
                        string.Join(";", (graph?.BaseColor ?? []).Concat(graph?.Normal ?? []).Select(entry => entry.Name + "=" + entry.Texture + Numbers(entry.Color))), string.Join(";", pictures.Where(folders.Replaced).Select(path => path + "=" + Mark(path)))))));
                }
            }
            catch (Exception) { item["reason"] = "Could not be read"; }
        });
        var sent = new JObject();
        foreach (var item in result)
        {
            foreach (var use in new[] { "texture", "normal", "packed" })
            {
                if (item.Value<string>(use) is not { } path || sent[path] != null || held?.Contains(path) == true) continue;
                var image = images[path].Value.Image!; var length = image.Value<string>("data")!.Length;
                if (length > budget) { item.Remove(use); if (use == "texture") item["reason"] = "Texture is too large to preview"; continue; }
                budget -= length; sent[path] = image;
            }
        }
        return new JObject { ["schemaVersion"] = 1, ["materials"] = new JArray(result), ["textures"] = sent };
    }

    static string Name(string path) => path[(path.LastIndexOf('/') + 1)..];

    /// <summary>
    /// Settings that change how the base color looks, recognized by the names artists commonly give them:
    /// a tint, brightness and saturation, repeats per texture, or a size in the world for textures projected onto it.
    /// </summary>
    static void Settings(JObject item, Dictionary<string, float> numbers, Dictionary<string, float[]> colors, Dictionary<string, bool> switches)
    {
        float? Number(Regex name) => numbers.Where(entry => name.IsMatch(entry.Key) && float.IsFinite(entry.Value)).OrderBy(entry => entry.Key.Length).Select(entry => (float?)entry.Value).FirstOrDefault();
        float light = Math.Clamp(Number(BrightnessNames()) ?? 1, 0, 8);
        var tint = colors.Where(entry => TintNames().IsMatch(entry.Key)).OrderBy(entry => entry.Key.Length).Select(entry => entry.Value).FirstOrDefault() ?? [1, 1, 1];
        if (item["texture"] != null && (light != 1 || tint.Any(value => value != 1))) item["tint"] = new JArray(tint.Select(value => Math.Clamp(value * light, 0, 8)));
        if (Number(SaturationNames()) is { } saturation && saturation != 1) item["saturation"] = Math.Clamp(saturation, 0, 4);
        if (switches.Any(entry => entry.Value && WorldNames().IsMatch(entry.Key) && !LayerNames().IsMatch(entry.Key))) item["world"] = Number(SizeNames()) is { } size && size >= 1 ? size : 256;
        else if (Number(TileNames()) is { } tile && tile > 0 && tile != 1) item["tile"] = Math.Min(tile, 256);
        if (Number(RoughMinNames()) != null || Number(RoughMaxNames()) != null) item["rough"] = new JArray(Math.Clamp(Number(RoughMinNames()) ?? 0, 0, 1), Math.Clamp(Number(RoughMaxNames()) ?? 1, 0, 1));
        if (Number(BumpNames()) is { } bumps && bumps != 1) item["bumps"] = Math.Clamp(bumps, 0, 3);
    }
    [GeneratedRegex(@"^(base |albedo |diffuse |colou?r )*brightness$", RegexOptions.IgnoreCase)] private static partial Regex BrightnessNames();
    [GeneratedRegex(@"^(base |albedo |diffuse |colou?r )*saturation$", RegexOptions.IgnoreCase)] private static partial Regex SaturationNames();
    [GeneratedRegex(@"^(base |albedo |diffuse |colou?r )*tint$", RegexOptions.IgnoreCase)] private static partial Regex TintNames();
    [GeneratedRegex(@"world ?(space|align)|tri-?plan", RegexOptions.IgnoreCase)] private static partial Regex WorldNames();
    [GeneratedRegex(@"^(base |world |texture )*(scale|size)$", RegexOptions.IgnoreCase)] private static partial Regex SizeNames();
    [GeneratedRegex(@"^(base |uv |texture )*(tile|tiling|uv ?scale)$", RegexOptions.IgnoreCase)] private static partial Regex TileNames();
    [GeneratedRegex(@"^(orm )?(min roughness|roughness min)$", RegexOptions.IgnoreCase)] private static partial Regex RoughMinNames();
    [GeneratedRegex(@"^(orm )?(max roughness|roughness max)$", RegexOptions.IgnoreCase)] private static partial Regex RoughMaxNames();
    [GeneratedRegex(@"^(base |baked )?normal (intensity|strength)$", RegexOptions.IgnoreCase)] private static partial Regex BumpNames();
    [GeneratedRegex(@"normal|(_|\b)(n|nrm)\b", RegexOptions.IgnoreCase)] private static partial Regex NormalNames();
    [GeneratedRegex(@"(_|\b)a?orm\b|(_|\b)arm\b|occlusion ?roughness ?metal", RegexOptions.IgnoreCase)] private static partial Regex PackedNames();
    [GeneratedRegex(@"overlay|detail|dirt|edge|moss|snow|blend", RegexOptions.IgnoreCase)] private static partial Regex LayerNames();

    static int Rank(string name, string path)
    {
        var text = name + " " + Name(path);
        return (ColorNames().IsMatch(text) ? 2 : 0) - (DataNames().IsMatch(text) ? 5 : 0) - (PlaceholderNames().IsMatch(text) ? 3 : 0);
    }
    [GeneratedRegex(@"albedo|base ?_?colou?r|diffuse|(_|\b)(bc|d|alb|col|basecolor)\b", RegexOptions.IgnoreCase)] private static partial Regex ColorNames();
    [GeneratedRegex(@"normal|rough|metal|height|displace|opacity|noise|distort|occlusion|emissi|detail|cubemap|(_|\b)(n|nrm|orm|orh|mrao|arm|ao|h|r|m|mask|masks)\b", RegexOptions.IgnoreCase)] private static partial Regex DataNames();

    [GeneratedRegex(@"blank|gradient|default", RegexOptions.IgnoreCase)] private static partial Regex PlaceholderNames();

    static IEnumerable<(string Name, PropertyData Value)> Parameters(NormalExport export, string list)
    {
        if (export[list] is not ArrayPropertyData values) yield break;
        foreach (var entry in values.Value.OfType<StructPropertyData>())
        {
            if (ParameterName(entry) is { } name && entry["ParameterValue"] is { } value) yield return (name, value);
        }
    }
    static string? ParameterName(StructPropertyData entry) => ((entry["ParameterInfo"] as StructPropertyData)?["Name"] as NamePropertyData ?? entry["ParameterName"] as NamePropertyData)?.Value?.ToString();

    static float[]? Color(PropertyData? property) => property is StructPropertyData { Value: [LinearColorPropertyData color, ..] } ? [color.Value.R, color.Value.G, color.Value.B] : null;

    static Graph Follow(UAsset asset) => new(Follow(asset, "BaseColor", "MaterialAttributes", "EmissiveColor"), Follow(asset, "Normal"));

    /// <summary>Everything that can reach the first connected input, nearest first.</summary>
    static List<Candidate> Follow(UAsset asset, params string[] inputs)
    {
        var start = asset.Exports.OfType<NormalExport>().Where(export => export.GetExportClassType().ToString() is "Material" or "MaterialEditorOnlyData").ToArray();
        var queue = new Queue<(int Index, int Distance)>(); var seen = new HashSet<int>(); var found = new List<Candidate>();
        void Inputs(PropertyData? value, int distance)
        {
            switch (value)
            {
                case ObjectPropertyData { Value: { } target } when target.IsExport(): if (seen.Add(target.Index)) queue.Enqueue((target.Index, distance)); break;
                case StructPropertyData data: foreach (var child in data.Value) Inputs(child, distance); break;
                case ArrayPropertyData data: foreach (var child in data.Value) Inputs(child, distance); break;
                // Material inputs carry a typed constant, so the expression link is read by name.
                case { } other when other.GetType().GetField("Expression", BindingFlags.Public | BindingFlags.Instance)?.GetValue(other) is FPackageIndex link && link.IsExport(): if (seen.Add(link.Index)) queue.Enqueue((link.Index, distance)); break;
            }
        }
        foreach (var name in inputs)
        {
            foreach (var export in start) Inputs(export[name], 0);
            while (queue.TryDequeue(out var entry) && seen.Count < 2000)
            {
                if (new FPackageIndex(entry.Index).ToExport(asset) is not NormalExport node) continue;
                var type = node.GetExportClassType().ToString();
                if (!type.StartsWith("MaterialExpression")) continue;
                var label = (node["ParameterName"] as NamePropertyData)?.Value?.ToString() ?? "";
                if (type.Contains("Texture") && node["Texture"] is ObjectPropertyData texture && PackageFolders.Package(asset, texture.Value) is { } path) found.Add(new(label, path, null, entry.Distance));
                else if (type.EndsWith("VectorParameter")) found.Add(new(label, null, Color(node["DefaultValue"]) ?? [0, 0, 0], entry.Distance));
                else if (type.Contains("Constant3Vector") || type.Contains("Constant4Vector")) found.Add(new("", null, Color(node["Constant"]) ?? [0, 0, 0], entry.Distance));
                // Coordinates choose where a texture is sampled, not its color.
                foreach (var property in node.Data) if (property.Name.ToString() is not ("Material" or "Function" or "Texture" or "Coordinates" or "GraphNode" or "SubgraphExpression")) Inputs(property, entry.Distance + 1);
            }
            if (found.Count > 0) break;
        }
        return found;
    }

    /// <summary>First mip of the source image, reduced to a preview. Compressed originals pass through unchanged.</summary>
    static (JObject? Image, bool Color) Texture(string file, int size, bool data)
    {
        var asset = MeshReader.Open(file, type => type == "Texture2D");
        var export = asset.Exports.OfType<NormalExport>().FirstOrDefault(entry => entry.GetExportClassType().ToString() == "Texture2D");
        if (export?["Source"] is not StructPropertyData source) return (null, false);
        var color = export["SRGB"] is not BoolPropertyData { Value: false };
        if (!color && !data) return (null, false);
        int width = (source["SizeX"] as IntPropertyData)?.Value ?? 0, height = (source["SizeY"] as IntPropertyData)?.Value ?? 0;
        var format = Enumeration(source["Format"]); var compression = Enumeration(source["CompressionFormat"]);
        if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return (null, color);
        int unit = format switch { "TSF_BGRA8" => 4, "TSF_G8" => 1, "TSF_RGBA16" => 8, "TSF_G16" => 2, _ => 0 };
        foreach (var payload in MeshReader.Payloads(file))
        {
            if (payload is [0x89, 0x50, 0x4e, 0x47, ..])
            {
                // Saved barely compressed, often 30 MB: reduce here instead of sending the original.
                if (Unpng(payload) is { } plain) return (Image("image/png", Png(plain.Data, plain.Width, plain.Height, 3, size)), color);
                return payload.Length > MaxEncoded / 4 ? (null, color) : (Image("image/png", payload), color);
            }
            if (payload is [0xff, 0xd8, 0xff, ..]) return payload.Length > MaxEncoded * 3 / 4 ? (null, color) : (Image("image/jpeg", payload), color);
            if (unit == 0 || compression is not ("TSCF_UEDELTA" or "TSCF_None" or "") || payload.LongLength < (long)width * height * unit) continue;
            if (compression == "TSCF_UEDELTA") Undelta(payload, width, height, unit);
            return (Image("image/png", Png(payload, width, height, unit, size)), color);
        }
        return (null, color);
    }
    static string Enumeration(PropertyData? property) => property switch { BytePropertyData { EnumValue: { } name } => name.ToString(), EnumPropertyData value => value.Value?.ToString() ?? "", _ => "" };
    static JObject Image(string mime, byte[] data) => new() { ["mime"] = mime, ["data"] = Convert.ToBase64String(data) };

    /// <summary>
    /// Each tile stores the difference from the row above it. Tile sizes are part of the saved format:
    /// strips up to 4 KB wide, split into rows of about 32K pixels.
    /// </summary>
    static void Undelta(byte[] data, int width, int height, int unit)
    {
        int stride = width * unit, strip = width;
        var whole = (long)width * height <= 136 * 136;
        if (!whole && stride > 4096)
        {
            int parts = (stride + 4095) / 4096, bytes = (stride + parts / 2) / parts;
            strip = ((bytes + 63) & ~63) / unit;
        }
        for (var x = 0; x < width; x += strip)
        {
            int columns = Math.Min(strip, width - x), rows = height;
            if (!whole)
            {
                long cuts = Math.Max(1, (long)columns * height / 32768);
                while (cuts > 512) cuts >>= 1;
                rows = (int)((height + cuts - 1) / cuts);
            }
            for (var y = 1; y < height; y++)
            {
                if (y % rows == 0) continue;
                var row = data.AsSpan(y * stride + x * unit, columns * unit); var above = data.AsSpan((y - 1) * stride + x * unit, columns * unit);
                if (unit is 1 or 4) for (var i = 0; i < row.Length; i++) row[i] += above[i];
                else
                {
                    var values = MemoryMarshal.Cast<byte, ushort>(row); var previous = MemoryMarshal.Cast<byte, ushort>(above);
                    for (var i = 0; i < values.Length; i++) values[i] = (ushort)(values[i] + previous[i] - 0x8080);
                }
            }
        }
    }

    /// <summary>Plain 8-bit RGB pixels of a common PNG; null for palettes and interlacing, which browsers can still read.</summary>
    static (byte[] Data, int Width, int Height)? Unpng(byte[] file)
    {
        int width = BinaryPrimitives.ReadInt32BigEndian(file.AsSpan(16)), height = BinaryPrimitives.ReadInt32BigEndian(file.AsSpan(20)), depth = file[24], kind = file[25];
        if (depth is not (8 or 16) || kind is not (0 or 2 or 4 or 6) || file[28] != 0 || width is < 1 or > 16384 || height is < 1 or > 16384) return null;
        using var body = new MemoryStream();
        for (var at = 8; at + 12 <= file.Length;)
        {
            var length = BinaryPrimitives.ReadInt32BigEndian(file.AsSpan(at));
            if (length < 0 || length > file.Length - at - 12) return null;
            if (file.AsSpan(at + 4, 4).SequenceEqual("IDAT"u8)) body.Write(file, at + 8, length);
            at += length + 12;
        }
        body.Position = 0; using var zip = new ZLibStream(body, CompressionMode.Decompress);
        int channels = kind switch { 0 => 1, 2 => 3, 4 => 2, _ => 4 }, bytes = depth / 8, unit = channels * bytes, stride = width * unit;
        byte[] row = new byte[stride], above = new byte[stride], pixels = new byte[checked(width * height * 3)];
        for (var y = 0; y < height; y++)
        {
            var filter = zip.ReadByte(); zip.ReadExactly(row);
            for (var i = filter == 0 ? stride : 0; i < stride; i++)
            {
                int left = i >= unit ? row[i - unit] : 0, up = above[i], corner = i >= unit ? above[i - unit] : 0;
                int guess = filter switch { 1 => left, 2 => up, 3 => (left + up) / 2, _ => 0 };
                if (filter == 4) { int p = left + up - corner, a = Math.Abs(p - left), b = Math.Abs(p - up), c = Math.Abs(p - corner); guess = a <= b && a <= c ? left : b <= c ? up : corner; }
                row[i] += (byte)guess;
            }
            for (var x = 0; x < width; x++) for (var c = 0; c < 3; c++) pixels[(y * width + x) * 3 + c] = row[x * unit + (channels < 3 ? 0 : c * bytes)];
            (row, above) = (above, row);
        }
        return (pixels, width, height);
    }

    static byte[] Png(byte[] data, int width, int height, int unit, int size)
    {
        var step = Math.Max(1, (Math.Max(width, height) + size - 1) / size);
        int columns = Math.Max(1, width / step), rows = Math.Max(1, height / step), channel = unit is 8 or 2 ? 2 : 1, stride = columns * 3 + 1;
        var pixels = new byte[stride * rows];
        for (var y = 0; y < rows; y++) for (var x = 0; x < columns; x++) for (var c = 0; c < 3; c++)
        {
            // 8-bit pixels are saved blue first, 16-bit pixels red first. Only the high byte matters here.
            var offset = unit switch { 3 => c, 4 => 2 - c, 8 => c * 2 + 1, 2 => 1, _ => 0 };
            int sum = 0, taps = Math.Min(step, 4);
            for (var v = 0; v < taps; v++) for (var u = 0; u < taps; u++) sum += data[((long)(y * step + v * step / taps) * width + x * step + u * step / taps) * unit + offset];
            pixels[y * stride + 1 + x * 3 + c] = (byte)(sum / (taps * taps));
        }
        using var body = new MemoryStream(); using (var zip = new ZLibStream(body, CompressionLevel.Fastest, true)) zip.Write(pixels);
        using var output = new MemoryStream(); output.Write([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        void Chunk(string name, byte[] content)
        {
            var block = new byte[content.Length + 12]; BinaryPrimitives.WriteInt32BigEndian(block, content.Length);
            System.Text.Encoding.ASCII.GetBytes(name, 0, 4, block, 4); content.CopyTo(block, 8);
            var crc = uint.MaxValue; foreach (var value in block.AsSpan(4, content.Length + 4)) crc = Crc[(crc ^ value) & 255] ^ crc >> 8;
            BinaryPrimitives.WriteUInt32BigEndian(block.AsSpan(content.Length + 8), ~crc); output.Write(block);
        }
        var header = new byte[13]; BinaryPrimitives.WriteInt32BigEndian(header, columns); BinaryPrimitives.WriteInt32BigEndian(header.AsSpan(4), rows); header[8] = 8; header[9] = 2;
        Chunk("IHDR", header); Chunk("IDAT", body.ToArray()); Chunk("IEND", []);
        return output.ToArray();
    }
    static readonly uint[] Crc = Enumerable.Range(0, 256).Select(value => { var crc = (uint)value; for (var bit = 0; bit < 8; bit++) crc = (crc & 1) != 0 ? 0xedb88320 ^ crc >> 1 : crc >> 1; return crc; }).ToArray();

    /// <summary>Material slots follow the tagged properties of a static mesh, without a tag of their own.</summary>
    public static List<(string Name, string Imported, string? Package)> Slots(string file)
    {
        // Parsing every export of a mesh can take gigabytes of memory; the slots only need its raw bytes.
        var asset = MeshReader.Open(file, CustomSerializationFlags.SkipParsingExports);
        var slots = Slots(asset);
        return slots.Count > 0 || asset.ObjectVersionUE5 != ObjectVersionUE5.UNKNOWN ? slots : Slots(MeshReader.Open(file));
    }

    static List<(string Name, string Imported, string? Package)> Slots(UAsset asset)
    {
        var mesh = asset.Exports.FirstOrDefault(export => export.GetExportClassType().ToString() == "StaticMesh");
        var data = mesh switch { RawExport raw => raw.Data, NormalExport normal => normal.Extras, _ => null } ?? [];
        // Older engines saved the slots as an ordinary property.
        if (mesh is NormalExport tagged && tagged["StaticMaterials"] is ArrayPropertyData saved)
            return saved.Value.OfType<StructPropertyData>().Select(slot => ((slot["MaterialSlotName"] as NamePropertyData)?.Value?.ToString() ?? "", (slot["ImportedMaterialSlotName"] as NamePropertyData)?.Value?.ToString() ?? "", PackageFolders.Package(asset, (slot["MaterialInterface"] as ObjectPropertyData)?.Value))).ToList();
        var names = asset.GetNameMapIndexList();
        string? Name(int at) { int index = BitConverter.ToInt32(data, at), number = BitConverter.ToInt32(data, at + 4); return index < 0 || index >= names.Count || number < 0 || number > 1 << 24 ? null : (names[index]?.Value ?? "") + (number > 0 ? "_" + (number - 1) : ""); }
        foreach (var length in new[] { 48, 44 }) for (var at = 0; at + 4 + length <= data.Length; at++)
        {
            var count = BitConverter.ToInt32(data, at);
            if (count is < 1 or > 256 || at + 4 + (long)count * length > data.Length) continue;
            var slots = new List<(string, string, string?)>(); var linked = false;
            for (var i = 0; i < count; i++)
            {
                var start = at + 4 + i * length; var index = new FPackageIndex(BitConverter.ToInt32(data, start));
                if (index.Index > asset.Exports.Count || index.Index < -asset.Imports.Count || Name(start + 4) is not { } name || Name(start + 12) is not { } imported || BitConverter.ToUInt32(data, start + 20) > 1 || BitConverter.ToUInt32(data, start + 24) > 1) break;
                if (!index.IsNull())
                {
                    var type = index.IsImport() ? index.ToImport(asset).ClassName : index.ToExport(asset).GetExportClassType();
                    if (type?.ToString()?.StartsWith("Material") != true) break;
                    linked = true;
                }
                slots.Add((name, imported, PackageFolders.Package(asset, index)));
            }
            if (linked && slots.Count == count) return slots;
        }
        return [];
    }
}
