using System.Collections.Concurrent;
using System.Diagnostics;
using System.Numerics;
using System.Runtime.InteropServices;
using Newtonsoft.Json.Linq;
using UAssetAPI;
using UAssetAPI.ExportTypes;
using UAssetAPI.PropertyTypes.Objects;
using UAssetAPI.PropertyTypes.Structs;
using UAssetAPI.UnrealTypes;

/// <summary>
/// A simplified level: where every saved static mesh stands, with rough shapes.
/// No lighting, materials, landscape or generated content. Bounded by time, actors and triangles.
/// </summary>
static class LevelReader
{
    const int MaxPlacements = 60_000, MeshTriangles = 1_500, MaxTriangles = 6_000_000;
    static readonly ParallelOptions Workers = new() { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount / 2, 2, 8) };

    sealed class Component
    {
        public string Actor = "", Name = "", Type = "";
        public string? Mesh, Parent, Template;
        public Vector3? Location, Rotation, Scale;
        public List<Matrix4x4> Instances = [];
    }
    sealed record Template(Dictionary<string, Component> Components, string? Parent);

    public static JObject Read(string map, string[] actorFiles, PackageFolders folders, int seconds)
    {
        var clock = Stopwatch.StartNew();
        bool Late(double share = 1) => clock.Elapsed.TotalSeconds > seconds * share;
        var components = new ConcurrentDictionary<string, Component>();
        var actors = new ConcurrentDictionary<string, string>();
        var skipped = new ConcurrentDictionary<string, int>();
        int read = 0, failed = 0;
        void Load(string file)
        {
            try { Collect(MeshReader.Open(file), components, actors, skipped); Interlocked.Increment(ref read); }
            catch (Exception) { Interlocked.Increment(ref failed); }
        }
        // The map comes first: it also initializes the reader's shared tables on one thread.
        Load(map);
        Parallel.ForEach(actorFiles, Workers, (file, state) => { if (Late(.6)) state.Stop(); else Load(file); });
        var actorTime = clock.ElapsedMilliseconds;

        string? Locate(string package) => folders.Locate(package);
        // Blueprint actors save only what differs from their class, so meshes often live in the Blueprint.
        var templates = new ConcurrentDictionary<string, Lazy<Template?>>();
        Template? Class(string package) => templates.GetOrAdd(package, key => new(() => { try { return Late() || Locate(key) is not { } file ? null : ReadTemplate(file); } catch (Exception) { return null; } })).Value;
        Component? Inherited(string? package, string name)
        {
            Component? found = null;
            for (var depth = 0; package != null && depth < 8; depth++)
            {
                if (Class(package) is not { } type) break;
                if (type.Components.TryGetValue(name, out var value)) { found ??= new() { Name = name }; Fill(found, value); }
                package = type.Parent;
            }
            return found;
        }
        Parallel.ForEach(components.Values, Workers, component =>
        {
            if (component.Template != null && Inherited(component.Template, component.Name) is { } value) Fill(component, value);
        });

        var worlds = new ConcurrentDictionary<string, Matrix4x4>();
        Matrix4x4 World(string key, int depth)
        {
            if (worlds.TryGetValue(key, out var saved)) return saved;
            if (!components.TryGetValue(key, out var component) || depth > 32) return Matrix4x4.Identity;
            var local = Local(component);
            return worlds[key] = component.Parent is { } parent && parent != key ? local * World(parent, depth + 1) : local;
        }
        var groups = components.Where(entry => entry.Value.Mesh != null).GroupBy(entry => entry.Value.Mesh!).ToArray();
        var shapes = new ConcurrentDictionary<string, (MeshReader.Mesh Mesh, bool Exact)>();
        // Every placement should appear: crowded levels get rougher shapes, rare meshes keep detail.
        static int Uses(IEnumerable<KeyValuePair<string, Component>> group) => group.Sum(entry => entry.Value.Type.Contains("Instanced") ? entry.Value.Instances.Count : 1);
        var total = Math.Max(1, groups.Sum(Uses));
        int Detail(int uses) => Math.Clamp(Math.Max(MaxTriangles / total, MaxTriangles / 100 / Math.Max(1, uses)), 60, MeshTriangles);
        // Read the most used shapes first in case time runs out.
        Parallel.ForEach(Partitioner.Create(groups.OrderByDescending(group => group.Count()).ToArray(), true), Workers, group =>
        {
            MeshReader.Mesh? mesh = null;
            try { if (!Late() && Locate(group.Key) is { } file) mesh = MeshReader.Read(file, Detail(Uses(group)), true).FirstOrDefault(); }
            catch (Exception) { }
            shapes[group.Key] = mesh == null ? (Cube, false) : (mesh, true);
        });

        var names = new List<string>(); var ids = new Dictionary<string, int>(); var meshes = new JArray();
        int placements = 0, unknown = 0, omitted = 0; long triangles = 0;
        foreach (var group in groups.OrderByDescending(group => group.Count()))
        {
            var (mesh, exact) = shapes[group.Key];
            var matrices = new List<float>(); var owners = new List<int>();
            foreach (var (key, component) in group)
            {
                var world = World(key, 0);
                if (!ids.TryGetValue(component.Actor, out var id)) { ids[component.Actor] = id = names.Count; names.Add(component.Actor); }
                foreach (var placement in component.Type.Contains("Instanced") ? component.Instances.Select(instance => instance * world) : [world])
                {
                    if (placements >= MaxPlacements || triangles + mesh.Indices.Length / 3 > MaxTriangles * 2L) { omitted++; continue; }
                    placements++; triangles += mesh.Indices.Length / 3; if (!exact) unknown++;
                    matrices.AddRange([placement.M11, placement.M12, placement.M13, placement.M14, placement.M21, placement.M22, placement.M23, placement.M24, placement.M31, placement.M32, placement.M33, placement.M34, placement.M41, placement.M42, placement.M43, placement.M44]);
                    owners.Add(id);
                }
            }
            if (owners.Count == 0) continue;
            var json = mesh.ToJson();
            json["name"] = group.Key; json["exact"] = exact; json["matrices"] = Convert.ToBase64String(MemoryMarshal.AsBytes<float>(matrices.ToArray())); json["actors"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(owners.ToArray()));
            meshes.Add(json);
        }
        return new JObject { ["schemaVersion"] = 1, ["meshes"] = meshes, ["actors"] = new JArray(names.Select(name => new JObject { ["id"] = name, ["label"] = actors.GetValueOrDefault(name) ?? name })),
            ["stats"] = new JObject { ["placements"] = placements, ["placeholders"] = unknown, ["omitted"] = omitted, ["triangles"] = triangles, ["packages"] = read, ["totalPackages"] = actorFiles.Length + 1, ["failed"] = failed, ["actorMs"] = actorTime, ["totalMs"] = clock.ElapsedMilliseconds },
            ["skipped"] = JObject.FromObject(skipped.OrderByDescending(entry => entry.Value).Take(12).ToDictionary(entry => entry.Key, entry => entry.Value)) };
    }

    /// <summary>One-metre placeholder where a shape cannot be read.</summary>
    static readonly MeshReader.Mesh Cube = new([-50, -50, -50, 50, -50, -50, 50, 50, -50, -50, 50, -50, -50, -50, 50, 50, -50, 50, 50, 50, 50, -50, 50, 50],
        [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7]);

    static void Fill(Component target, Component from)
    {
        target.Mesh ??= from.Mesh; target.Location ??= from.Location; target.Rotation ??= from.Rotation; target.Scale ??= from.Scale;
        if (target.Instances.Count == 0) target.Instances = from.Instances;
    }

    static Matrix4x4 Local(Component component)
    {
        var scale = component.Scale ?? Vector3.One; var rotation = (component.Rotation ?? Vector3.Zero) * (MathF.PI / 180);
        float sp = MathF.Sin(rotation.X), cp = MathF.Cos(rotation.X), sy = MathF.Sin(rotation.Y), cy = MathF.Cos(rotation.Y), sr = MathF.Sin(rotation.Z), cr = MathF.Cos(rotation.Z);
        var matrix = new Matrix4x4(cp * cy * scale.X, cp * sy * scale.X, sp * scale.X, 0,
            (sr * sp * cy - cr * sy) * scale.Y, (sr * sp * sy + cr * cy) * scale.Y, -sr * cp * scale.Y, 0,
            -(cr * sp * cy + sr * sy) * scale.Z, (cy * sr - cr * sp * sy) * scale.Z, cr * cp * scale.Z, 0, 0, 0, 0, 1);
        matrix.Translation = component.Location ?? Vector3.Zero;
        return matrix;
    }

    static void Collect(UAsset asset, ConcurrentDictionary<string, Component> components, ConcurrentDictionary<string, string> actors, ConcurrentDictionary<string, int> skipped)
    {
        foreach (var export in asset.Exports.OfType<NormalExport>())
        {
            var path = Key(asset, export.ObjectName.ToString(), export.OuterIndex, out var level);
            if (level == null) continue;
            var type = export.GetExportClassType().ToString();
            if (!path.Contains('.'))
            {
                if (export["ActorLabel"] is StrPropertyData label && label.Value != null) actors[path] = label.Value.ToString();
                if (type is "Landscape" or "LandscapeStreamingProxy" or "LevelInstance" or "PackedLevelActor" or "Brush" or "InstancedFoliageActor") skipped.AddOrUpdate(type, 1, (_, count) => count + 1);
                continue;
            }
            // Only direct components: anything deeper is a sub-object.
            if (path.Count(letter => letter == '.') != 1 || ReadComponent(asset, export, type) is not { } component) continue;
            component.Actor = path[..path.IndexOf('.')];
            component.Name = path[(path.IndexOf('.') + 1)..];
            var owner = export.OuterIndex.IsExport() ? export.OuterIndex.ToExport(asset) : null;
            if (owner != null && owner.ClassIndex.IsImport()) component.Template = Package(asset, owner.ClassIndex);
            components[path] = component;
        }
    }

    static Component? ReadComponent(UAsset asset, NormalExport export, string type)
    {
        var placed = type.EndsWith("Component");
        if (!placed && export["RelativeLocation"] == null && export["StaticMesh"] == null && export["AttachParent"] == null) return null;
        var component = new Component { Type = type };
        if (export["StaticMesh"] is ObjectPropertyData mesh && mesh.Value.IsImport()) component.Mesh = Package(asset, mesh.Value);
        if (export["AttachParent"] is ObjectPropertyData parent && !parent.Value.IsNull())
            component.Parent = parent.Value.IsExport() ? Key(asset, parent.Value.ToExport(asset).ObjectName.ToString(), parent.Value.ToExport(asset).OuterIndex, out _) : Key(asset, parent.Value.ToImport(asset).ObjectName.ToString(), parent.Value.ToImport(asset).OuterIndex, out _);
        component.Location = Vector(export["RelativeLocation"]); component.Scale = Vector(export["RelativeScale3D"]);
        if (export["RelativeRotation"] is StructPropertyData { Value: [RotatorPropertyData angle, ..] }) component.Rotation = new((float)angle.Value.Pitch, (float)angle.Value.Yaw, (float)angle.Value.Roll);
        if (type.Contains("Instanced")) component.Instances = Instances(export.Extras);
        return component;
    }

    static Vector3? Vector(PropertyData? property) => property is StructPropertyData { Value: [VectorPropertyData value, ..] } ? new((float)value.Value.X, (float)value.Value.Y, (float)value.Value.Z) : null;

    /// <summary>Instance transforms are a counted array of 4x4 double matrices after the tagged properties.</summary>
    static List<Matrix4x4> Instances(byte[]? tail)
    {
        var result = new List<Matrix4x4>();
        if (tail == null) return result;
        for (var at = 0; at + 8 <= Math.Min(tail.Length, 64); at += 4)
        {
            int unit = BitConverter.ToInt32(tail, at), count = BitConverter.ToInt32(tail, at + 4);
            if (unit != 128 || count <= 0 || count > MaxPlacements || at + 8 + (long)unit * count > tail.Length) continue;
            for (var i = 0; i < count; i++)
            {
                var m = MemoryMarshal.Cast<byte, double>(tail.AsSpan(at + 8 + i * unit, unit));
                result.Add(new((float)m[0], (float)m[1], (float)m[2], 0, (float)m[4], (float)m[5], (float)m[6], 0, (float)m[8], (float)m[9], (float)m[10], 0, (float)m[12], (float)m[13], (float)m[14], 1));
            }
            break;
        }
        return result;
    }

    static Template ReadTemplate(string file)
    {
        var asset = MeshReader.Open(file);
        var result = new Dictionary<string, Component>(); string? parent = null;
        foreach (var export in asset.Exports)
        {
            var type = export.GetExportClassType().ToString();
            if (type.EndsWith("BlueprintGeneratedClass") && export.SuperIndex.IsImport()) parent = Package(asset, export.SuperIndex);
            if (export is not NormalExport normal) continue;
            var name = export.ObjectName.ToString();
            var inherited = export.OuterIndex.IsExport() && export.OuterIndex.ToExport(asset).ObjectName.ToString().StartsWith("Default__");
            if (!name.EndsWith("_GEN_VARIABLE") && !inherited || ReadComponent(asset, normal, type) is not { } component) continue;
            component.Parent = null;
            result[name.Replace("_GEN_VARIABLE", "")] = component;
        }
        return new(result, parent != null && !parent.StartsWith("/Script/") ? parent : null);
    }

    /// <summary>"Actor.Component" for anything under a persistent level; the same key works across actor packages.</summary>
    static string Key(UAsset asset, string name, FPackageIndex outer, out string? level)
    {
        level = null;
        for (var depth = 0; depth < 16 && !outer.IsNull(); depth++)
        {
            string next; FPackageIndex up;
            if (outer.IsExport()) { var export = outer.ToExport(asset); next = export.ObjectName.ToString(); up = export.OuterIndex; }
            else { var import = outer.ToImport(asset); next = import.ObjectName.ToString(); up = import.OuterIndex; }
            if (next == "PersistentLevel") { level = next; break; }
            name = next + "." + name; outer = up;
        }
        return name;
    }

    static string? Package(UAsset asset, FPackageIndex index)
    {
        for (var depth = 0; index.IsImport() && depth < 16; depth++) { var import = index.ToImport(asset); if (import.OuterIndex.IsNull()) return import.ObjectName.ToString(); index = import.OuterIndex; }
        return null;
    }
}
