using System.Buffers.Binary;
using System.IO.Compression;
using System.Numerics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using Newtonsoft.Json.Linq;
using UAssetAPI;
using UAssetAPI.UnrealTypes;

/// <summary>
/// Reads editor source geometry straight from an uncooked package, without starting Unreal.
/// Payloads are compressed with Oodle; the library comes from the user's own engine install and is never bundled.
/// </summary>
static class MeshReader
{
    /// <summary>Uvs hold two values per triangle corner; Groups one material group per triangle; Joints and Weights the four strongest bones per vertex.</summary>
    public sealed record Mesh(float[] Positions, int[] Indices, int SourceTriangles = 0, float[]? Uvs = null, int[]? Groups = null, string[]? GroupNames = null, ushort[]? Joints = null, float[]? Weights = null)
    {
        public JObject ToJson() => new() { ["vertexCount"] = Positions.Length / 3, ["triangleCount"] = Indices.Length / 3, ["simplified"] = SourceTriangles > 0, ["sourceTriangles"] = SourceTriangles > 0 ? SourceTriangles : Indices.Length / 3,
            ["positions"] = Convert.ToBase64String(MemoryMarshal.AsBytes<float>(Positions)), ["indices"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(Indices)) };
    }

    const int MaxPayload = 256 * 1024 * 1024;
    static readonly byte[] Magic = [0xb7, 0x75, 0x63, 0x62], OldMagic = [0xc1, 0x83, 0x2a, 0x9e];
    static readonly object Gate = new();
    static string? library;
    /// <summary>Whether compressed geometry can be read.</summary>
    public static bool HasLibrary => library != null;
    static nint handle;

    [DllImport("oo2core", EntryPoint = "OodleLZ_Decompress")]
    static extern unsafe long Decompress(byte* source, long sourceSize, byte* target, long targetSize, int fuzzSafe, int checkCrc, int verbosity, void* windowBase, long windowSize, void* callback, void* callbackData, void* scratch, long scratchSize, int threadPhase);

    /// <summary>Load the decompressor of an installed engine once per process.</summary>
    public static void UseLibrary(string path)
    {
        lock (Gate)
        {
            if (library != null) return;
            if (!Path.IsPathFullyQualified(path) || !System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(path), @"^oo2core(_\d+_win64)?\.dll$", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) throw new InvalidDataException("Invalid decompression library.");
            handle = NativeLibrary.Load(path);
            NativeLibrary.SetDllImportResolver(Assembly.GetExecutingAssembly(), (name, _, _) => name == "oo2core" ? handle : 0);
            library = path;
        }
    }

    /// <summary>Material slot of every triangle. Groups name the slot they were imported for; an unnamed group uses its own position.</summary>
    public static int[] TriangleSlots(Mesh mesh, List<(string Name, string Imported, string? Package)> slots)
    {
        int Slot(int group) { var name = group >= 0 && group < mesh.GroupNames?.Length ? mesh.GroupNames[group] : ""; var index = slots.FindIndex(slot => slot.Imported == name); if (index < 0) index = slots.FindIndex(slot => slot.Name == name); return index >= 0 ? index : Math.Clamp(group, 0, slots.Count - 1); }
        var map = new Dictionary<int, int>(); var parts = new int[mesh.Indices.Length / 3];
        for (var i = 0; i < parts.Length; i++) { var group = mesh.Groups?[i] ?? 0; if (!map.TryGetValue(group, out var slot)) map[group] = slot = Slot(group); parts[i] = slot; }
        return parts;
    }

    /// <summary>Source LODs with the material slot of every triangle.</summary>
    public static JObject Surface(string file, int maxTriangles)
    {
        var meshes = Read(file, maxTriangles, false, true);
        List<(string Name, string Imported, string? Package)> slots = [];
        try { if (meshes.Count > 0) slots = MaterialReader.Slots(file); } catch (Exception) { /* Shapes still work without materials. */ }
        var lods = meshes.Select(mesh =>
        {
            var json = mesh.ToJson();
            if (slots.Count == 0 || mesh.Uvs == null) return json;
            var parts = TriangleSlots(mesh, slots);
            json["uvs"] = Convert.ToBase64String(MemoryMarshal.AsBytes<float>(mesh.Uvs)); json["slots"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(parts));
            return json;
        });
        return new JObject { ["lods"] = new JArray(lods), ["materials"] = new JArray(slots.Select(slot => new JObject { ["name"] = slot.Name, ["package"] = slot.Package })) };
    }

    /// <summary>
    /// The first source LOD of several meshes, each with its own triangle limit, for a closer look at a level.
    /// Meshes that no longer fit the reply are left out; a viewer keeps the rough shape it has.
    /// </summary>
    public static JObject Shapes(string[] packages, int[] limits, PackageFolders folders)
    {
        var found = new JObject?[packages.Length];
        Parallel.For(0, packages.Length, new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount / 2, 1, 6) }, index =>
        {
            try
            {
                if (folders.Locate(packages[index]) is not { } file || Read(file, Math.Clamp(limits[index], 60, 60_000), true, true, .9).FirstOrDefault() is not { } mesh) return;
                var json = mesh.ToJson(); json["normals"] = Convert.ToBase64String(MemoryMarshal.AsBytes<sbyte>(Normals(mesh)));
                List<(string Name, string Imported, string? Package)> slots = [];
                try { if (mesh.Uvs != null) slots = MaterialReader.Slots(file); } catch (Exception) { /* Shapes still work without materials. */ }
                if (slots.Count > 0)
                {
                    json["uvs"] = Convert.ToBase64String(MemoryMarshal.AsBytes<float>(mesh.Uvs!)); json["slots"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(TriangleSlots(mesh, slots)));
                }
                found[index] = json;
            }
            catch (Exception) { /* The rough shape stays. */ }
        });
        var meshes = new JObject(); long budget = 24 * 1024 * 1024;
        for (var i = 0; i < packages.Length; i++)
        {
            if (found[i] is not { } json) continue;
            long size = new[] { "positions", "indices", "normals", "uvs", "slots" }.Sum(name => json.Value<string>(name)?.Length ?? 0);
            if (size > budget) continue;
            budget -= size; meshes[packages[i]] = json;
        }
        return new JObject { ["schemaVersion"] = 1, ["meshes"] = meshes };
    }

    /// <summary>Three signed bytes per triangle corner, smoothed across edges flatter than 45 degrees.</summary>
    static sbyte[] Normals(Mesh mesh)
    {
        var count = mesh.Indices.Length / 3; var faces = new Vector3[count]; var starts = new int[mesh.Positions.Length / 3 + 1];
        Vector3 Point(int index) => new(mesh.Positions[index * 3], mesh.Positions[index * 3 + 1], mesh.Positions[index * 3 + 2]);
        for (var face = 0; face < count; face++) { var a = Point(mesh.Indices[face * 3]); faces[face] = Vector3.Cross(Point(mesh.Indices[face * 3 + 1]) - a, Point(mesh.Indices[face * 3 + 2]) - a); }
        foreach (var vertex in mesh.Indices) starts[vertex + 1]++;
        for (var i = 1; i < starts.Length; i++) starts[i] += starts[i - 1];
        var around = new int[mesh.Indices.Length]; var next = starts[..^1];
        for (var corner = 0; corner < mesh.Indices.Length; corner++) around[next[mesh.Indices[corner]]++] = corner / 3;
        var units = faces.Select(face => face.Length() is > 0 and var length ? face / length : Vector3.UnitZ).ToArray(); var result = new sbyte[mesh.Indices.Length * 3];
        for (var corner = 0; corner < mesh.Indices.Length; corner++)
        {
            int from = starts[mesh.Indices[corner]], to = starts[mesh.Indices[corner] + 1]; var own = units[corner / 3]; var sum = Vector3.Zero;
            // Fans with hundreds of faces keep their own flat normal: smoothing them costs more than it shows.
            if (to - from <= 64) for (var i = from; i < to; i++) if (Vector3.Dot(own, units[around[i]]) >= .7f) sum += faces[around[i]];
            var normal = sum.Length() is > 0 and var size ? sum / size : own;
            result[corner * 3] = (sbyte)MathF.Round(normal.X * 127); result[corner * 3 + 1] = (sbyte)MathF.Round(normal.Y * 127); result[corner * 3 + 2] = (sbyte)MathF.Round(normal.Z * 127);
        }
        return result;
    }

    /// <summary>Open a package that the Unreal editor may also have open.</summary>
    public static UAsset Open(string file, CustomSerializationFlags also = CustomSerializationFlags.None) => Open(file, out _, also);
    public static UAsset Open(string file, out byte[] bytes, CustomSerializationFlags also = CustomSerializationFlags.None)
    {
        if (new FileInfo(file).Length > MaxPayload) throw new InvalidDataException("Asset exceeds the 256 MB limit.");
        var asset = new UAsset(EngineVersion.UNKNOWN) { FilePath = file, CustomSerializationFlags = CustomSerializationFlags.SkipPreloadDependencyLoading | also };
        using var reader = new AssetBinaryReader(new MemoryStream(bytes = Bytes(file)), asset);
        asset.Read(reader);
        return asset;
    }

    static readonly FieldInfo? BulkStart = typeof(UAsset).GetField("BulkDataStartOffset", BindingFlags.NonPublic | BindingFlags.Public | BindingFlags.Instance);
    /// <summary>Where the bulk data of an opened package begins, or 0 when unknown.</summary>
    public static long BulkDataStart(this UAsset asset) => BulkStart?.GetValue(asset) is { } value ? Convert.ToInt64(value) : 0;

    /// <summary>Open a package and parse only the exports of some classes. Others stay raw: parsing them can take gigabytes of memory.</summary>
    public static UAsset Open(string file, Func<string, bool> wanted)
    {
        var asset = Open(file, CustomSerializationFlags.SkipParsingExports);
        using var reader = new AssetBinaryReader(new MemoryStream(Bytes(file)), asset);
        for (var i = 0; i < asset.Exports.Count; i++) if (wanted(asset.Exports[i].GetExportClassType().ToString())) asset.ParseExport(reader, i);
        return asset;
    }
    static byte[] Bytes(string file)
    {
        using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var bytes = new byte[stream.Length]; stream.ReadExactly(bytes); return bytes;
    }

    /// <summary>Every decodable editor payload in a package, in saved order.</summary>
    public static IEnumerable<byte[]> Payloads(string file)
    {
        if (new FileInfo(file).Length > MaxPayload) throw new InvalidDataException("Asset exceeds the 256 MB limit.");
        var bytes = Bytes(file); var found = false;
        for (var at = 0; at < bytes.Length;)
        {
            var next = bytes.AsSpan(at).IndexOf(Magic);
            if (next < 0) break;
            at += next;
            var payload = Payload(bytes, at, out var size);
            if (payload == null) { at += 4; continue; }
            at += size; found = true;
            yield return payload;
        }
        if (found) yield break;
        // Assets last saved by Unreal Engine 4 keep the same data in zlib blocks.
        for (var at = 0; at < bytes.Length;)
        {
            var next = bytes.AsSpan(at).IndexOf(OldMagic);
            if (next < 0) yield break;
            at += next;
            var payload = Inflate(bytes, at, out var size);
            at += payload == null ? 4 : size;
            if (payload != null) yield return payload;
        }
    }

    static byte[]? Inflate(byte[] bytes, int at, out int size)
    {
        size = 0;
        if (at + 32 > bytes.Length) return null;
        ulong block = BitConverter.ToUInt64(bytes, at + 8), saved = BitConverter.ToUInt64(bytes, at + 16), raw = BitConverter.ToUInt64(bytes, at + 24);
        if (BitConverter.ToUInt32(bytes, at + 4) != 0 || block is 0 or > 1 << 24 || raw is 0 or > MaxPayload || saved > (ulong)(bytes.Length - at)) return null;
        var blocks = (int)((raw + block - 1) / block); long source = at + 32 + 16L * blocks; var target = 0;
        if (source + (long)saved > bytes.Length) return null;
        var result = new byte[raw];
        try
        {
            for (var i = 0; i < blocks; i++)
            {
                long length = BitConverter.ToInt64(bytes, at + 32 + 16 * i), full = BitConverter.ToInt64(bytes, at + 40 + 16 * i);
                if (length <= 0 || full <= 0 || source + length > bytes.Length || target + full > result.Length) return null;
                using var zip = new ZLibStream(new MemoryStream(bytes, (int)source, (int)length), CompressionMode.Decompress);
                zip.ReadExactly(result, target, (int)full); source += length; target += (int)full;
            }
        }
        catch (Exception error) when (error is InvalidDataException or EndOfStreamException) { return null; }
        size = (int)(source - at);
        return target == result.Length ? result : null;
    }

    /// <summary>Source meshes in saved order, normally one per source LOD.</summary>
    public static List<Mesh> Read(string file, int maxTriangles = 0, bool firstOnly = false, bool surface = false, double step = 2 / 3d)
    {
        var result = new List<Mesh>();
        foreach (var payload in Payloads(file))
        {
            // Other editor payloads share the container; only mesh descriptions start with these tables.
            if (Parse(payload, surface) is not { } mesh) continue;
            result.Add(maxTriangles > 0 && mesh.Indices.Length / 3 > maxTriangles ? Simplify(mesh, maxTriangles, step) : mesh);
            if (firstOnly || result.Count >= 16) break;
        }
        return result;
    }

    /// <summary>The most detailed saved mesh that carries bone weights, or null when none does.</summary>
    public static Mesh? Skinned(string file, int maxTriangles)
    {
        Mesh? best = null; var seen = 0;
        foreach (var payload in Payloads(file))
        {
            if (Parse(payload, false, true) is { Weights: not null } mesh && mesh.Indices.Length > (best?.Indices.Length ?? 0)) best = mesh;
            if (++seen >= 32) break;
        }
        return best != null && best.Indices.Length / 3 > maxTriangles ? Simplify(best, maxTriangles, 2 / 3d) : best;
    }

    static unsafe byte[]? Payload(byte[] bytes, int at, out int size)
    {
        size = 0;
        const int header = 64;
        if (at + header > bytes.Length) return null;
        var head = bytes.AsSpan(at, header);
        int method = head[8], exponent = head[11];
        var blocks = BinaryPrimitives.ReadUInt32BigEndian(head[12..]);
        ulong raw = BinaryPrimitives.ReadUInt64BigEndian(head[16..]), total = BinaryPrimitives.ReadUInt64BigEndian(head[24..]);
        if (raw is 0 or > MaxPayload || total < header || total > (ulong)(bytes.Length - at)) return null;
        size = (int)total;
        if (method == 0) return raw + header == total ? bytes.AsSpan(at + header, (int)raw).ToArray() : null;
        if (method != 3 || exponent is < 12 or > 28 || blocks == 0 || header + 4L * blocks > size || library == null) return null;
        var result = new byte[raw];
        long source = at + header + 4L * blocks, target = 0, block = 1L << exponent;
        for (var i = 0; i < blocks; i++)
        {
            long saved = BinaryPrimitives.ReadUInt32BigEndian(bytes.AsSpan(at + header + 4 * i)), length = Math.Min(block, (long)raw - target);
            if (saved <= 0 || length <= 0 || source + saved > at + (long)size) return null;
            if (saved == length) Array.Copy(bytes, source, result, target, length);
            else fixed (byte* from = &bytes[source], to = &result[target])
                if (Decompress(from, saved, to, length, 1, 0, 0, null, 0, null, null, null, 0, 3) != length) return null;
            source += saved; target += length;
        }
        return target == (long)raw ? result : null;
    }

    /// <summary>A mesh description is a list of element tables, each with typed attribute columns.</summary>
    static Mesh? Parse(byte[] data, bool surface, bool skin = false)
    {
        var at = 0;
        int Int() { var value = BinaryPrimitives.ReadInt32LittleEndian(data.AsSpan(at)); at += 4; return value; }
        int Count(int max = int.MaxValue) { var value = Int(); return value >= 0 && value <= Math.Min(max, data.Length) ? value : throw new InvalidDataException("Invalid mesh table."); }
        string Name() { var length = Count(1024); var text = length == 0 ? "" : Encoding.UTF8.GetString(data, at, length - 1); at += length; return text.Trim(); }
        List<string>? Names()
        {
            var list = new List<string>();
            if (at + 4 > data.Length) return null;
            var left = Int();
            if (left < 0 || left > 4096) return null;
            for (; left > 0; left--)
            {
                if (at + 4 > data.Length) return null;
                var length = Int();
                if (length < 0 || length > 1024 || length > data.Length - at || length > 0 && data[at + length - 1] != 0) return null;
                list.Add(length == 0 ? "" : Encoding.UTF8.GetString(data, at, length - 1).Trim()); at += length;
            }
            return list;
        }
        try
        {
            if (data.Length < 16 || Int() is < 1 or > 64 || BinaryPrimitives.ReadInt32LittleEndian(data.AsSpan(4)) != 9 || Encoding.ASCII.GetString(data, 8, 8) != "Vertices") return skin ? null : ParseOld(data, surface);
            float[]? positions = null; int[]? corners = null, triangles = null, group = null; float[]? uv = null; uint[]? alive = null; List<string>? groupNames = null; ushort[]? joints = null; float[]? weights = null;
            at = 0;
            for (var tables = Count(64); tables > 0 && (triangles == null || surface); tables--)
            {
                var table = Name();
                for (var channel = Count(16); channel > 0; channel--)
                {
                    var used = new uint[(Count() + 31) / 32];
                    Buffer.BlockCopy(data, at, used, 0, used.Length * 4); at += used.Length * 4;
                    Int(); Count(); // Holes, then the attribute row count.
                    if (table == "Triangles") alive = used;
                    for (var columns = Count(256); columns > 0; columns--)
                    {
                        var name = Name(); int type = Count(16), extent = Count(); Count();
                        // Variable-length columns (skin weights) use another layout.
                        if (extent == 0)
                        {
                            if (!skin || type > 4) throw new InvalidDataException("Unsupported mesh attribute.");
                            var size = type switch { 0 => 16, 1 => 12, 2 => 8, _ => 4 };
                            for (var layers = Count(64); layers > 0; layers--)
                            {
                                var wanted = table == "Vertices" && (name is "SkinWeights" or "SkinWeights-Default") && type == 4 && weights == null;
                                var lists = new List<(int Start, int Count)>();
                                for (var chunks = Count(); chunks > 0; chunks--)
                                {
                                    var stored = Count(); var from = at; at = checked(at + stored * size);
                                    // Each chunk covers 256 rows: where each one starts, its length and its capacity.
                                    var rows = Count(256); var starts = at; at += rows * 12;
                                    if (at > data.Length) throw new InvalidDataException("Invalid mesh column.");
                                    for (var row = 0; wanted && row < rows; row++)
                                    {
                                        int first = BitConverter.ToInt32(data, starts + row * 4), length = BitConverter.ToInt32(data, starts + (rows + row) * 4);
                                        if (first < 0 || length < 0 || (long)first + length > stored) throw new InvalidDataException("Invalid mesh column.");
                                        lists.Add((from + first * 4, length));
                                    }
                                }
                                Count(); at += size;
                                if (wanted) (joints, weights) = Strongest(data, lists);
                            }
                            at += size; Int();
                            continue;
                        }
                        var unit = 0;
                        for (var layers = Count(64); layers > 0; layers--)
                        {
                            Count();
                            if (type == 6)
                            {
                                // Some versions write one more number before the names; accept whichever reads as text.
                                var from = at; var list = Names();
                                if (list == null) { at = from + 4; list = Names(); }
                                // Names come last. Without them, triangles fall back to the group's own position.
                                if (table == "PolygonGroups" && name == "ImportedMaterialSlotName") { groupNames = list; goto Done; }
                                if (list == null) throw new InvalidDataException("Invalid mesh names.");
                                continue;
                            }
                            unit = Count(256); var length = checked(unit * Count());
                            if (length > data.Length - at) throw new InvalidDataException("Invalid mesh column.");
                            if (table == "Vertices" && name == "Position" && unit == 12) Buffer.BlockCopy(data, at, positions = new float[length / 4], 0, length);
                            else if (table == "VertexInstances" && name == "VertexIndex" && unit == 4) Buffer.BlockCopy(data, at, corners = new int[length / 4], 0, length);
                            else if (table == "Triangles" && name == "VertexInstanceIndex" && unit == 4) Buffer.BlockCopy(data, at, triangles = new int[length / 4], 0, length);
                            else if (surface && table == "VertexInstances" && name == "TextureCoordinate" && unit == 8 && uv == null) Buffer.BlockCopy(data, at, uv = new float[length / 4], 0, length);
                            else if (surface && table == "Triangles" && name == "PolygonGroupIndex" && unit == 4) Buffer.BlockCopy(data, at, group = new int[length / 4], 0, length);
                            at += length;
                        }
                        // Default value, then flags.
                        if (type == 6) Name(); else at += type switch { 0 => 16, 1 => 12, 2 => 8, 7 => unit, _ => 4 };
                        Int();
                    }
                }
            }
            Done:
            if (Build(positions, corners, triangles, alive, uv, group, groupNames) is not { } built) return null;
            return weights != null && weights.Length == built.Positions.Length / 3 * 4 ? built with { Joints = joints, Weights = weights } : built;
        }
        catch (Exception error) when (error is InvalidDataException or ArgumentException or OverflowException or IndexOutOfRangeException) { return null; }
    }

    /// <summary>The four strongest bones of every vertex, normalized. Each saved influence packs a bone index and a 16-bit weight.</summary>
    static (ushort[], float[]) Strongest(byte[] data, List<(int Start, int Count)> lists)
    {
        var joints = new ushort[lists.Count * 4]; var weights = new float[lists.Count * 4];
        for (var vertex = 0; vertex < lists.Count; vertex++)
        {
            var (start, count) = lists[vertex]; var total = 0f;
            for (var i = 0; i < count; i++)
            {
                ushort bone = BitConverter.ToUInt16(data, start + i * 4 + 2); float weight = BitConverter.ToUInt16(data, start + i * 4);
                for (var slot = vertex * 4; slot < vertex * 4 + 4; slot++) if (weight > weights[slot]) { (weights[slot], weight) = (weight, weights[slot]); (joints[slot], bone) = (bone, joints[slot]); }
            }
            for (var slot = vertex * 4; slot < vertex * 4 + 4; slot++) total += weights[slot];
            if (total > 0) for (var slot = vertex * 4; slot < vertex * 4 + 4; slot++) weights[slot] /= total;
            else weights[vertex * 4] = 1;
        }
        return (joints, weights);
    }

    /// <summary>Unreal Engine 4 layout. Polygons list their corners, or none in later versions, which save the triangles last.</summary>
    static Mesh? ParseOld(byte[] data, bool surface)
    {
        var at = 0;
        int Int() { var value = BinaryPrimitives.ReadInt32LittleEndian(data.AsSpan(at)); at += 4; return value; }
        int Count(int max = int.MaxValue) { var value = Int(); return value >= 0 && value <= Math.Min(max, data.Length) ? value : throw new InvalidDataException("Invalid mesh table."); }
        string Name() { var length = Count(1024); var text = length == 0 ? "" : Encoding.UTF8.GetString(data, at, length - 1); at += length; return text.Trim(); }
        // Deleted elements keep their number, so every table starts with the numbers in use.
        IEnumerable<int> Used(int size) { var words = at; at += (size + 31) / 32 * 4; for (var i = 0; i < size; i++) if ((BitConverter.ToUInt32(data, words + i / 32 * 4) >> (i % 32) & 1) != 0) yield return i; }
        int Table() => Count(data.Length > int.MaxValue / 8 ? int.MaxValue : data.Length * 8);
        try
        {
            foreach (var _ in Used(Table())) { }
            var corners = new int[Table()]; foreach (var i in Used(corners.Length)) corners[i] = Int();
            foreach (var _ in Used(Table())) at += 8;
            var triangles = new List<int>(); var group = new List<int>();
            var materials = new Dictionary<int, int>();
            foreach (var polygon in Used(Table()))
            {
                var sides = Count(1024); var from = at; at += sides * 4; var material = materials[polygon] = Int();
                for (var i = 2; i < sides; i++) { triangles.AddRange([BitConverter.ToInt32(data, from), BitConverter.ToInt32(data, from + (i - 1) * 4), BitConverter.ToInt32(data, from + i * 4)]); group.Add(material); }
            }
            foreach (var _ in Used(Table())) { }
            float[]? positions = null, uv = null; List<string>? groupNames = null;
            foreach (var table in new[] { "Vertices", "VertexInstances", "Edges", "Polygons", "PolygonGroups" })
            {
                if (positions != null && !surface && triangles.Count > 0) break;
                Count();
                for (var columns = Count(256); columns > 0; columns--)
                {
                    var name = Name(); int type = Count(16); Count();
                    var unit = 0;
                    for (var layers = Count(64); layers > 0; layers--)
                    {
                        if (type == 6) { var list = new List<string>(); for (var left = Count(4096); left > 0; left--) list.Add(Name()); if (name == "ImportedMaterialSlotName") groupNames ??= list; continue; }
                        unit = Count(256); var length = checked(unit * Count());
                        if (length > data.Length - at) throw new InvalidDataException("Invalid mesh column.");
                        if (table == "Vertices" && name == "Position" && unit == 12) Buffer.BlockCopy(data, at, positions = new float[length / 4], 0, length);
                        else if (surface && name == "TextureCoordinate" && unit == 8 && uv == null) Buffer.BlockCopy(data, at, uv = new float[length / 4], 0, length);
                        at += length;
                    }
                    if (type == 6) Name(); else at += type switch { 0 => 16, 1 => 12, 2 => 8, _ => 4 };
                    Int();
                }
            }
            if (triangles.Count == 0) foreach (var _ in Used(Table())) { triangles.AddRange([Int(), Int(), Int()]); group.Add(materials.GetValueOrDefault(Int())); }
            return Build(positions, corners, triangles.ToArray(), null, uv, group.ToArray(), groupNames);
        }
        catch (Exception error) when (error is InvalidDataException or ArgumentException or OverflowException or IndexOutOfRangeException) { return null; }
    }

    static Mesh? Build(float[]? positions, int[]? corners, int[]? triangles, uint[]? alive, float[]? uv, int[]? group, List<string>? groupNames)
    {
        try
        {
            if (positions == null || corners == null || triangles == null || triangles.Length == 0) return null;
            var indices = new List<int>(triangles.Length); var uvs = uv == null ? null : new List<float>(triangles.Length * 2); var groups = group == null ? null : new List<int>(group.Length);
            for (var i = 0; i + 2 < triangles.Length; i += 3)
            {
                if (alive != null && (alive[i / 96] >> (i / 3 % 32) & 1) == 0) continue;
                groups?.Add(group![i / 3]);
                for (var corner = 0; corner < 3; corner++)
                {
                    if (uvs != null) { var wedge = triangles[i + corner] * 2; uvs.Add(uv![wedge]); uvs.Add(uv[wedge + 1]); }
                    var vertex = corners[triangles[i + corner]];
                    if (vertex < 0 || vertex >= positions.Length / 3) return null;
                    indices.Add(vertex);
                }
            }
            return positions.All(float.IsFinite) ? new Mesh(positions, indices.ToArray(), 0, uvs != null && uvs.All(float.IsFinite) ? uvs.ToArray() : null, groups?.ToArray(), groupNames?.ToArray()) : null;
        }
        catch (Exception error) when (error is InvalidDataException or ArgumentException or IndexOutOfRangeException or OverflowException) { return null; }
    }

    /// <summary>Merge vertices on a grid: a rough shape, fast, for overviews only.</summary>
    static Mesh Simplify(Mesh mesh, int maxTriangles, double step)
    {
        var (min, max) = Bounds(mesh.Positions);
        var span = Math.Max(1e-3f, Math.Max(max[0] - min[0], Math.Max(max[1] - min[1], max[2] - min[2])));
        for (var grid = Math.Clamp((int)Math.Sqrt(maxTriangles) * 2, 8, 512); ; grid = (int)(grid * step))
        {
            var cells = new Dictionary<(int, int, int), int>(); var positions = new List<float>(); var kept = new List<int>(); var remap = new int[mesh.Positions.Length / 3];
            for (var i = 0; i < remap.Length; i++)
            {
                float x = mesh.Positions[i * 3], y = mesh.Positions[i * 3 + 1], z = mesh.Positions[i * 3 + 2];
                var cell = ((int)((x - min[0]) / span * grid), (int)((y - min[1]) / span * grid), (int)((z - min[2]) / span * grid));
                if (!cells.TryGetValue(cell, out var index)) { cells[cell] = index = positions.Count / 3; kept.Add(i); positions.Add(x); positions.Add(y); positions.Add(z); }
                remap[i] = index;
            }
            var indices = new List<int>(); var uvs = new List<float>(); var groups = new List<int>(); var seen = new HashSet<(int, int, int)>();
            for (var i = 0; i < mesh.Indices.Length; i += 3)
            {
                int a = remap[mesh.Indices[i]], b = remap[mesh.Indices[i + 1]], c = remap[mesh.Indices[i + 2]];
                if (a == b || b == c || a == c) continue;
                int low = Math.Min(a, Math.Min(b, c)), high = Math.Max(a, Math.Max(b, c));
                if (seen.Add((low, a + b + c - low - high, high))) 
                {
                    indices.Add(a); indices.Add(b); indices.Add(c);
                    if (mesh.Uvs != null) uvs.AddRange(mesh.Uvs.AsSpan(i * 2, 6));
                    if (mesh.Groups != null) groups.Add(mesh.Groups[i / 3]);
                }
            }
            if (indices.Count / 3 <= maxTriangles || grid <= 4) return new Mesh(positions.ToArray(), indices.ToArray(), mesh.Indices.Length / 3, mesh.Uvs == null ? null : uvs.ToArray(), mesh.Groups == null ? null : groups.ToArray(), mesh.GroupNames,
                mesh.Joints == null ? null : kept.SelectMany(i => mesh.Joints[(i * 4)..(i * 4 + 4)]).ToArray(), mesh.Weights == null ? null : kept.SelectMany(i => mesh.Weights[(i * 4)..(i * 4 + 4)]).ToArray());
        }
    }

    public static (float[] Min, float[] Max) Bounds(float[] positions)
    {
        float[] min = [float.MaxValue, float.MaxValue, float.MaxValue], max = [float.MinValue, float.MinValue, float.MinValue];
        for (var i = 0; i < positions.Length; i++) { min[i % 3] = Math.Min(min[i % 3], positions[i]); max[i % 3] = Math.Max(max[i % 3], positions[i]); }
        return (min, max);
    }
}
