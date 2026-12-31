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
/// No lighting, landscape or generated content. Bounded by time, actors and triangles.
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
        /// <summary>Materials that replace those of the mesh, by slot. An empty entry keeps the mesh's own.</summary>
        public string?[]? Materials;
    }
    sealed record Template(Dictionary<string, Component> Components, string? Parent);

    /// <summary>What one revision saved: components by "Actor.Component", and actor labels.</summary>
    sealed class Revision
    {
        public readonly ConcurrentDictionary<string, Component> Components = new();
        public readonly ConcurrentDictionary<string, string> Labels = new();
        public readonly ConcurrentDictionary<string, int> Skipped = new();
        public readonly ConcurrentDictionary<string, Matrix4x4> Worlds = new();

        public Matrix4x4 World(string key, int depth = 0)
        {
            if (Worlds.TryGetValue(key, out var saved)) return saved;
            if (!Components.TryGetValue(key, out var component) || depth > 32) return Matrix4x4.Identity;
            var local = Local(component);
            return Worlds[key] = component.Parent is { } parent && parent != key ? local * World(parent, depth + 1) : local;
        }

        public Matrix4x4[] Places(string key)
        {
            var component = Components[key]; var world = World(key);
            return component.Type.Contains("Instanced") ? component.Instances.Select(instance => instance * world).ToArray() : [world];
        }
    }
    const byte Before = 1, After = 2;
    /// <summary>One component with one mesh, in the revisions that have it.</summary>
    sealed record Placed(string Key, string Mesh, byte Sides);

    /// <summary>
    /// Actor files prefixed with "1" and a tab belong to the earlier revision only, "2" to the later one; others to both.
    /// With an earlier map, every placement says which revisions have it, so a viewer can switch between them.
    /// With `surfaces`, meshes carry texture coordinates and every placement says which materials it wears.
    /// </summary>
    public static JObject Read(string map, string? earlier, string[] actorFiles, PackageFolders folders, int seconds, bool surfaces)
    {
        var clock = Stopwatch.StartNew();
        bool Late(double share = 1) => clock.Elapsed.TotalSeconds > seconds * share;
        Revision before = new(), after = new();
        int read = 0, failed = 0;
        void Load(string file, byte sides)
        {
            try
            {
                var asset = MeshReader.Open(file);
                // Both revisions hold the same component objects when they share a file.
                Collect(asset, (sides & After) != 0 ? after : before, (sides & After) != 0 && (sides & Before) != 0 ? before : null);
                Interlocked.Increment(ref read);
            }
            catch (Exception) { Interlocked.Increment(ref failed); }
        }
        // The map comes first: it also initializes the reader's shared tables on one thread.
        Load(map, After);
        if (earlier != null) Load(earlier, Before);
        Parallel.ForEach(actorFiles, Workers, (file, state) =>
        {
            if (Late(.6)) { state.Stop(); return; }
            var own = file.Length > 2 && file[1] == '\t';
            var sides = own ? (byte)(file[0] - '0') : (byte)(Before | After);
            Load(own ? file[2..] : file, earlier == null ? After : sides);
        });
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
        Parallel.ForEach(before.Components.Values.Concat(after.Components.Values).Distinct(), Workers, component =>
        {
            if (component.Template != null && Inherited(component.Template, component.Name) is { } value) Fill(component, value);
        });

        IEnumerable<Placed> Split(string key)
        {
            string? was = before.Components.GetValueOrDefault(key)?.Mesh, now = after.Components.GetValueOrDefault(key)?.Mesh;
            if (was != null && was == now) { yield return new(key, now, Before | After); yield break; }
            if (now != null) yield return new(key, now, After);
            if (was != null) yield return new(key, was, Before);
        }
        var groups = after.Components.Keys.Concat(before.Components.Keys.Where(key => !after.Components.ContainsKey(key))).SelectMany(Split).GroupBy(entry => entry.Mesh).ToArray();
        var shapes = new ConcurrentDictionary<string, (MeshReader.Mesh Mesh, bool Exact, List<(string Name, string Imported, string? Package)> Slots)>();
        // Every placement should appear: crowded levels get rougher shapes, rare meshes keep detail.
        int Uses(IEnumerable<Placed> group) => group.Sum(entry => ((entry.Sides & After) != 0 ? after : before).Components[entry.Key] is var component && component.Type.Contains("Instanced") ? component.Instances.Count : 1);
        var total = Math.Max(1, groups.Sum(Uses));
        int Detail(int uses) => Math.Clamp(Math.Max(MaxTriangles / total, MaxTriangles / 100 / Math.Max(1, uses)), 60, MeshTriangles);
        // Read the most used shapes first in case time runs out.
        Parallel.ForEach(Partitioner.Create(groups.OrderByDescending(group => group.Count()).ToArray(), true), Workers, group =>
        {
            MeshReader.Mesh? mesh = null; List<(string Name, string Imported, string? Package)> slots = [];
            try { if (!Late() && Locate(group.Key) is { } file) {
                mesh = MeshReader.Read(file, Detail(Uses(group)), true, surfaces).FirstOrDefault();
                if (surfaces && mesh?.Uvs != null) slots = MaterialReader.Slots(file);
            } }
            catch (Exception) { }
            shapes[group.Key] = mesh == null ? (Cube, false, []) : (mesh, true, slots);
        });

        var names = new List<string>(); var ids = new Dictionary<string, int>(); var meshes = new JArray();
        var packages = new List<string>(); var packageIds = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        int Material(string? package) { if (package == null) return -1; if (!packageIds.TryGetValue(package, out var id)) { packageIds[package] = id = packages.Count; packages.Add(package); } return id; }
        int placements = 0, unknown = 0, omitted = 0; long triangles = 0;
        foreach (var group in groups.OrderByDescending(group => group.Count()))
        {
            var (mesh, exact, slots) = shapes[group.Key];
            // Each distinct set of materials is a look; a placement can change its look without moving.
            var looks = new List<int[]>(); var lookIds = new Dictionary<string, int>(); var worn = new List<int>(); var wornBefore = new List<int>();
            int Look(Component component)
            {
                var look = slots.Select((slot, index) => Material(component.Materials?.ElementAtOrDefault(index) ?? slot.Package)).ToArray(); var id = string.Join(',', look);
                if (!lookIds.TryGetValue(id, out var found)) { lookIds[id] = found = looks.Count; looks.Add(look); }
                return found;
            }
            var matrices = new List<float>(); var owners = new List<int>(); var revisions = new List<byte>();
            foreach (var (key, _, sides) in group)
            {
                var actor = key[..key.IndexOf('.')];
                if (!ids.TryGetValue(actor, out var id)) { ids[actor] = id = names.Count; names.Add(actor); }
                Matrix4x4[] was = (sides & Before) != 0 ? before.Places(key) : [], now = (sides & After) != 0 ? after.Places(key) : [];
                int lookNow = slots.Count > 0 && (sides & After) != 0 ? Look(after.Components[key]) : -1, lookWas = slots.Count > 0 && (sides & Before) != 0 ? Look(before.Components[key]) : lookNow;
                if ((sides & After) == 0) lookNow = lookWas;
                // An instance that did not move is stored once for both revisions.
                var places = new List<(Matrix4x4 At, byte Sides)>();
                for (var i = 0; i < Math.Max(was.Length, now.Length); i++)
                {
                    if (i < was.Length && i < now.Length && was[i] == now[i]) { places.Add((now[i], Before | After)); continue; }
                    if (i < now.Length) places.Add((now[i], After));
                    if (i < was.Length) places.Add((was[i], Before));
                }
                foreach (var (placement, revision) in places)
                {
                    if (placements >= MaxPlacements || triangles + mesh.Indices.Length / 3 > MaxTriangles * 2L) { omitted++; continue; }
                    placements++; triangles += mesh.Indices.Length / 3; if (!exact) unknown++;
                    matrices.AddRange([placement.M11, placement.M12, placement.M13, placement.M14, placement.M21, placement.M22, placement.M23, placement.M24, placement.M31, placement.M32, placement.M33, placement.M34, placement.M41, placement.M42, placement.M43, placement.M44]);
                    owners.Add(id); revisions.Add(revision); worn.Add(lookNow); wornBefore.Add(lookWas);
                }
            }
            if (owners.Count == 0) continue;
            var json = mesh.ToJson();
            json["name"] = group.Key; json["exact"] = exact; json["matrices"] = Convert.ToBase64String(MemoryMarshal.AsBytes<float>(matrices.ToArray())); json["actors"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(owners.ToArray()));
            if (earlier != null && revisions.Any(value => value != (Before | After))) json["sides"] = Convert.ToBase64String(revisions.ToArray());
            if (slots.Count > 0)
            {
                json["uvs"] = Convert.ToBase64String(MemoryMarshal.AsBytes<float>(mesh.Uvs)); json["slots"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(MeshReader.TriangleSlots(mesh, slots)));
                json["looks"] = new JArray(looks.Select(look => new JArray(look))); json["look"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(worn.ToArray()));
                if (!worn.SequenceEqual(wornBefore)) json["lookBefore"] = Convert.ToBase64String(MemoryMarshal.AsBytes<int>(wornBefore.ToArray()));
            }
            meshes.Add(json);
        }
        var result = new JObject { ["schemaVersion"] = 1, ["meshes"] = meshes, ["actors"] = new JArray(names.Select(name => new JObject { ["id"] = name, ["label"] = after.Labels.GetValueOrDefault(name) ?? before.Labels.GetValueOrDefault(name) ?? name })),
            ["stats"] = new JObject { ["placements"] = placements, ["placeholders"] = unknown, ["omitted"] = omitted, ["triangles"] = triangles, ["packages"] = read, ["totalPackages"] = actorFiles.Length + (earlier == null ? 1 : 2), ["failed"] = failed, ["actorMs"] = actorTime, ["totalMs"] = clock.ElapsedMilliseconds },
            ["skipped"] = JObject.FromObject(before.Skipped.Where(entry => !after.Skipped.ContainsKey(entry.Key)).Concat(after.Skipped).OrderByDescending(entry => entry.Value).Take(12).ToDictionary(entry => entry.Key, entry => entry.Value)) };
        if (surfaces) result["materials"] = new JArray(packages);
        return result;
    }

    /// <summary>One-metre placeholder where a shape cannot be read.</summary>
    static readonly MeshReader.Mesh Cube = new([-50, -50, -50, 50, -50, -50, 50, 50, -50, -50, 50, -50, -50, -50, 50, 50, -50, 50, 50, 50, 50, -50, 50, 50],
        [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7]);

    static void Fill(Component target, Component from)
    {
        target.Mesh ??= from.Mesh; target.Location ??= from.Location; target.Rotation ??= from.Rotation; target.Scale ??= from.Scale; target.Materials ??= from.Materials;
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

    static void Collect(UAsset asset, Revision revision, Revision? other)
    {
        foreach (var export in asset.Exports.OfType<NormalExport>())
        {
            var path = Key(asset, export.ObjectName.ToString(), export.OuterIndex, out var level);
            if (level == null) continue;
            var type = export.GetExportClassType().ToString();
            if (!path.Contains('.'))
            {
                if (export["ActorLabel"] is StrPropertyData label && label.Value != null) { revision.Labels[path] = label.Value.ToString(); if (other != null) other.Labels[path] = label.Value.ToString(); }
                if (type is "Landscape" or "LandscapeStreamingProxy" or "LevelInstance" or "PackedLevelActor" or "Brush" or "InstancedFoliageActor") revision.Skipped.AddOrUpdate(type, 1, (_, count) => count + 1);
                continue;
            }
            // Only direct components: anything deeper is a sub-object.
            if (path.Count(letter => letter == '.') != 1 || ReadComponent(asset, export, type) is not { } component) continue;
            component.Actor = path[..path.IndexOf('.')];
            component.Name = path[(path.IndexOf('.') + 1)..];
            var owner = export.OuterIndex.IsExport() ? export.OuterIndex.ToExport(asset) : null;
            if (owner != null && owner.ClassIndex.IsImport()) component.Template = Package(asset, owner.ClassIndex);
            revision.Components[path] = component; if (other != null) other.Components[path] = component;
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
        if (export["OverrideMaterials"] is ArrayPropertyData materials) component.Materials = materials.Value.Select(entry => entry is ObjectPropertyData { Value: { } link } && link.IsImport() ? Package(asset, link) : null).ToArray();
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
