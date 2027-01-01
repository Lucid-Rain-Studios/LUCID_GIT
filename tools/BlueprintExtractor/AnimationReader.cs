using System.Runtime.InteropServices;
using Newtonsoft.Json.Linq;
using UAssetAPI;
using UAssetAPI.ExportTypes;
using UAssetAPI.PropertyTypes.Objects;
using UAssetAPI.PropertyTypes.Structs;
using UAssetAPI.UnrealTypes;
using UAssetAPI.UnrealTypes.EngineEnums;

/// <summary>
/// Bone motion of an uncooked AnimSequence, with the skeleton and mesh it is previewed on, without starting Unreal.
/// Poses are the saved source keys: no compression, additive conversion, curves, inverse kinematics or notifies.
/// </summary>
static class AnimationReader
{
    /// <summary>Poses kept per clip, counted in bones times frames. Longer clips keep fewer frames per second.</summary>
    const int MaxPoses = 400_000, MaxBones = 4096;
    /// <summary>Position, rotation quaternion and scale.</summary>
    const int Stride = 10;

    sealed record Bone(string Name, int Parent, double[] Pose);
    sealed record Rig(string? SkeletonPackage, string? MeshName, string? MeshPackage, List<Bone> Bones, MeshReader.Mesh? Mesh, string? Reason);
    enum Retarget { Animation, Skeleton, AnimationScaled, AnimationRelative, OrientAndScale }

    /// <summary>Chosen names the mesh to show for a skeleton, by package. Other skeletons show their own preview mesh.</summary>
    public static JObject Read(string? before, string? after, PackageFolders folders, int maxTriangles, Dictionary<string, string>? chosen = null)
    {
        var rigs = new Dictionary<(string?, string?), int>(); var saved = new JArray();
        JObject? Side(string? file)
        {
            if (file == null) return null;
            try { return Clip(file, folders, maxTriangles, chosen, rigs, saved); }
            catch (Exception error) when (error is InvalidDataException or FormatException or ArgumentException or InvalidOperationException or InvalidCastException or IOException or NullReferenceException or IndexOutOfRangeException or OverflowException or KeyNotFoundException)
            { return new JObject { ["reason"] = error is InvalidDataException ? error.Message : "This animation could not be decoded." }; }
        }
        return new JObject { ["schemaVersion"] = 1, ["left"] = Side(before), ["right"] = Side(after), ["rigs"] = saved };
    }

    static JObject Clip(string file, PackageFolders folders, int maxTriangles, Dictionary<string, string>? chosen, Dictionary<(string?, string?), int> rigs, JArray saved)
    {
        var asset = MeshReader.Open(file, type => type is "AnimSequence" or "MovieScene" or "MovieSceneControlRigParameterSection");
        NormalExport? Find(string type) => asset.Exports.OfType<NormalExport>().FirstOrDefault(export => export.GetExportClassType().ToString() == type);
        if (!asset.Exports.Any(export => export.GetExportClassType().ToString() == "AnimSequence")) throw new InvalidDataException("Only animation sequences can be played.");
        var sequence = Find("AnimSequence") ?? Fields(asset);
        var section = Find("MovieSceneControlRigParameterSection");
        if (section?["TransformParameterNamesAndCurves"] is not ArrayPropertyData { Value.Length: > 0 } tracks || Find("MovieScene") is not { } scene)
            throw new InvalidDataException("This animation has no readable bone keys. It may be cooked, or saved by an older Unreal version.");

        var tick = Rate(scene["TickResolution"]) ?? 30; var display = Rate(scene["DisplayRate"]) ?? tick;
        var (first, end) = Range(scene["PlaybackRange"]);
        var curves = new List<(string Name, Channel?[] Channels)>();
        foreach (var track in tracks.Value.OfType<StructPropertyData>())
        {
            if ((track["ParameterName"] as NamePropertyData)?.Value?.ToString() is not { } control) continue;
            var cut = control.IndexOf("_CONTROL", StringComparison.Ordinal); var channels = new Channel?[9];
            foreach (var property in track.Value)
            {
                var group = property.Name.ToString() switch { "Translation" => 0, "Rotation" => 3, "Scale" => 6, _ => -1 };
                if (group >= 0 && property.ArrayIndex is >= 0 and < 3 && Values(property) is { } value) channels[group + property.ArrayIndex] = value;
            }
            if (channels.Any(channel => channel is { HasData: true })) curves.Add((cut < 0 ? control : control[..cut], channels));
        }
        if (curves.Count == 0) throw new InvalidDataException("This animation has no readable bone keys.");
        // Without a saved range, the keys themselves say how long it is.
        if (end <= first) { first = 0; end = curves.SelectMany(curve => curve.Channels).Max(channel => channel is { Times.Length: > 0 } ? channel.Times[^1] : 0) + 1; }
        var intervals = Math.Max(0, (int)Math.Round((end - 1 - first) * display / tick));

        var rigIndex = Resolve(asset, sequence, folders, maxTriangles, chosen, rigs, saved, out var rig, out var skeleton, out var modes);
        var bones = rig.Bones; var parts = new List<(int Bone, Channel?[] Channels, double[] Source, Retarget Mode)>(); var unknown = 0;
        var byName = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase); for (var i = 0; i < bones.Count; i++) byName.TryAdd(bones[i].Name, i);
        var sources = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase); for (var i = 0; i < skeleton.Count; i++) sources.TryAdd(skeleton[i].Name, i);
        foreach (var (name, channels) in curves)
        {
            // A preview mesh may leave out bones of its skeleton, which is normal.
            if (!byName.TryGetValue(name, out var bone)) { if (!sources.ContainsKey(name)) unknown++; continue; }
            var source = sources.TryGetValue(name, out var index) ? skeleton[index].Pose : bones[bone].Pose;
            parts.Add((bone, channels, source, index < modes.Length && sources.ContainsKey(name) ? modes[index] : Retarget.Animation));
        }
        if (parts.Count == 0) throw new InvalidDataException("No bone of this animation belongs to its skeleton.");

        var step = Math.Max(1, (int)Math.Ceiling((intervals + 1L) * parts.Count / (double)MaxPoses));
        var frames = new List<int>(); for (var frame = 0; frame < intervals; frame += step) frames.Add(frame); frames.Add(intervals);
        var poses = new float[frames.Count * parts.Count * Stride]; var at = 0;
        foreach (var frame in frames)
        {
            var time = first + frame * tick / display;
            foreach (var (bone, channels, source, mode) in parts)
            {
                double Value(int channel, double otherwise) => channels[channel] is { HasData: true } curve ? curve.At(time) : otherwise;
                double[] move = [Value(0, 0), Value(1, 0), Value(2, 0)]; Moved(move, source, bones[bone].Pose, mode);
                var turn = Quaternion(Value(3, 0), Value(4, 0), Value(5, 0));
                foreach (var value in (double[])[.. move, .. turn, Value(6, 1), Value(7, 1), Value(8, 1)]) poses[at++] = double.IsFinite(value) ? (float)value : 0;
            }
        }
        var rate = sequence?["RateScale"] is FloatPropertyData { Value: var scale } && float.IsFinite(scale) && scale != 0 ? scale : 1;
        return new JObject
        {
            ["rig"] = rigIndex, ["frames"] = intervals + 1, ["frameRate"] = display, ["seconds"] = intervals / display, ["rateScale"] = rate, ["unknownBones"] = unknown,
            ["additive"] = sequence?["AdditiveAnimType"] is EnumPropertyData or BytePropertyData, ["bones"] = new JArray(parts.Select(part => part.Bone)),
            ["samples"] = new JArray(frames), ["poses"] = Convert.ToBase64String(MemoryMarshal.AsBytes<float>(poses)),
        };
    }

    /// <summary>Fields of a sequence that holds one unreadable array, such as notifies of a newer version.</summary>
    static NormalExport? Fields(UAsset asset)
    {
        try
        {
            var raw = asset.Exports.OfType<RawExport>().First(export => export.GetExportClassType().ToString() == "AnimSequence"); var normal = raw.ConvertToChildExport<NormalExport>();
            using var reader = new AssetBinaryReader(new MemoryStream(raw.Data), asset);
            TaggedExportRecovery.ReadFields(reader, normal);
            return normal;
        }
        catch (Exception) { return null; }
    }

    /// <summary>Position of a bone on a body with other proportions, as its skeleton asks for.</summary>
    static void Moved(double[] move, double[] source, double[] target, Retarget mode)
    {
        if (mode == Retarget.Animation || Enumerable.Range(0, 3).All(i => Math.Abs(source[i] - target[i]) < 1e-3) && mode != Retarget.Skeleton) return;
        if (mode == Retarget.Skeleton) { Array.Copy(target, move, 3); return; }
        if (mode == Retarget.AnimationRelative) { for (var i = 0; i < 3; i++) move[i] += target[i] - source[i]; return; }
        double from = Math.Sqrt(source[0] * source[0] + source[1] * source[1] + source[2] * source[2]), to = Math.Sqrt(target[0] * target[0] + target[1] * target[1] + target[2] * target[2]);
        if (from < 1e-3) return;
        if (mode == Retarget.OrientAndScale && to >= 1e-3)
        {
            // Shortest turn from the source direction to the target one.
            double[] a = [source[0] / from, source[1] / from, source[2] / from], b = [target[0] / to, target[1] / to, target[2] / to];
            double w = 1 + a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
            if (w > 1e-6)
            {
                double[] q = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; var size = Math.Sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + w * w);
                for (var i = 0; i < 3; i++) q[i] /= size; w /= size;
                double[] t = [2 * (q[1] * move[2] - q[2] * move[1]), 2 * (q[2] * move[0] - q[0] * move[2]), 2 * (q[0] * move[1] - q[1] * move[0])];
                double[] turned = [move[0] + w * t[0] + q[1] * t[2] - q[2] * t[1], move[1] + w * t[1] + q[2] * t[0] - q[0] * t[2], move[2] + w * t[2] + q[0] * t[1] - q[1] * t[0]];
                turned.CopyTo(move, 0);
            }
        }
        for (var i = 0; i < 3; i++) move[i] *= to / from;
    }

    /// <summary>Unreal's rotation from degrees around X (roll), Y (pitch) and Z (yaw).</summary>
    static double[] Quaternion(double roll, double pitch, double yaw)
    {
        const double half = Math.PI / 360;
        double sr = Math.Sin(roll % 360 * half), cr = Math.Cos(roll % 360 * half), sp = Math.Sin(pitch % 360 * half), cp = Math.Cos(pitch % 360 * half), sy = Math.Sin(yaw % 360 * half), cy = Math.Cos(yaw % 360 * half);
        return [cr * sp * sy - sr * cp * cy, -cr * sp * cy - sr * cp * sy, cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy];
    }

    // ---- Keys -----------------------------------------------------------------------------------------------------

    sealed record Channel(double[] Times, double[] Keys, ERichCurveInterpMode[] Modes, float[] Arrive, float[] Leave, double? Default)
    {
        public bool HasData => Times.Length > 0 || Default != null;
        public double At(double time)
        {
            if (Times.Length == 0) return Default ?? 0;
            if (time <= Times[0]) return Keys[0];
            if (time >= Times[^1]) return Keys[^1];
            var next = Array.BinarySearch(Times, time);
            if (next >= 0) return Keys[next];
            next = ~next; int last = next - 1; double span = Times[next] - Times[last], part = (time - Times[last]) / span;
            if (Modes[last] == ERichCurveInterpMode.RCIM_Constant) return Keys[last];
            if (Modes[last] != ERichCurveInterpMode.RCIM_Cubic) return Keys[last] + (Keys[next] - Keys[last]) * part;
            double square = part * part, cube = square * part;
            return (2 * cube - 3 * square + 1) * Keys[last] + (cube - 2 * square + part) * Leave[last] * span + (3 * square - 2 * cube) * Keys[next] + (cube - square) * Arrive[next] * span;
        }
    }
    static Channel? Values(PropertyData property)
    {
        if (property is StructPropertyData { Value: [var inner, ..] }) property = inner;
        return property switch
        {
            MovieSceneFloatChannelPropertyData { Value: { } value } => Build(value, item => item),
            MovieSceneDoubleChannelPropertyData { Value: { } value } => Build(value, item => item),
            _ => null,
        };
        static Channel Build<T>(FMovieSceneChannel<T> value, Func<T, double> number)
        {
            if (value.Times.Length != value.Values.Length) throw new InvalidDataException("This animation has damaged bone keys.");
            return new(value.Times.Select(time => (double)time.Value).ToArray(), value.Values.Select(key => number(key.Value)).ToArray(), value.Values.Select(key => key.InterpMode).ToArray(),
                value.Values.Select(key => key.Tangent.ArriveTangent).ToArray(), value.Values.Select(key => key.Tangent.LeaveTangent).ToArray(), value.bHasDefaultValue ? number(value.DefaultValue) : null);
        }
    }

    static double? Rate(PropertyData? property)
    {
        if (property is not StructPropertyData value) return null;
        // Values equal to the engine default are not saved.
        double numerator = (value["Numerator"] as IntPropertyData)?.Value ?? 60000, denominator = (value["Denominator"] as IntPropertyData)?.Value ?? 1;
        return numerator > 0 && denominator > 0 && numerator / denominator <= 1_000_000 ? numerator / denominator : null;
    }
    /// <summary>First frame, and the one after the last.</summary>
    static (double First, double End) Range(PropertyData? property)
    {
        if (property is StructPropertyData { Value: [var inner, ..] }) property = inner;
        if (property is not MovieSceneFrameRangePropertyData { Value: var range } || range.LowerBound.Type == ERangeBoundTypes.Open || range.UpperBound.Type == ERangeBoundTypes.Open) return (0, 0);
        return (range.LowerBound.Value.Value + (range.LowerBound.Type == ERangeBoundTypes.Exclusive ? 1 : 0), range.UpperBound.Value.Value + (range.UpperBound.Type == ERangeBoundTypes.Inclusive ? 1 : 0));
    }

    // ---- Skeleton and mesh ------------------------------------------------------------------------------------------

    static int Resolve(UAsset asset, NormalExport? sequence, PackageFolders folders, int maxTriangles, Dictionary<string, string>? chosen, Dictionary<(string?, string?), int> rigs, JArray saved, out Rig rig, out List<Bone> skeleton, out Retarget[] modes)
    {
        var package = PackageFolders.Package(asset, (sequence?["Skeleton"] as ObjectPropertyData)?.Value)
            ?? asset.Imports.Where(import => import.ClassName.ToString() == "Skeleton").Select(import => PackageFolders.Package(asset, import.OuterIndex)).FirstOrDefault();
        if (package == null) throw new InvalidDataException("This animation names no skeleton.");
        if (folders.Locate(package) is not { } file) throw new InvalidDataException("The skeleton of this animation was not found: " + package);
        var owner = MeshReader.Open(file, type => type == "Skeleton");
        var export = owner.Exports.OfType<NormalExport>().FirstOrDefault(item => item.GetExportClassType().ToString() == "Skeleton");
        skeleton = Bones(owner, export?.Extras) ?? throw new InvalidDataException("The skeleton of this animation could not be read: " + package);
        modes = (export!["BoneTree"] as ArrayPropertyData)?.Value.OfType<StructPropertyData>().Select(item => Mode(item["TranslationRetargetingMode"])).ToArray() ?? [];

        List<Bone>? body = null; MeshReader.Mesh? mesh = null; string? used = null, usedPackage = null, reason = null; var pick = chosen?.GetValueOrDefault(package);
        foreach (var candidate in new[] { pick, Soft(sequence?["PreviewSkeletalMesh"]), Soft(export["PreviewSkeletalMesh"]) }.Concat(Nearby(file, package)).OfType<string>().Distinct())
        {
            var path = Path.IsPathFullyQualified(candidate) ? candidate : folders.Locate(candidate);
            if (path == null) { reason ??= (candidate == pick ? "The chosen mesh" : "The preview mesh") + " was not found: " + candidate; continue; }
            if (candidate == pick && (MeshFinder.Skeleton(path) is not { } own || !own.Equals(package, StringComparison.OrdinalIgnoreCase) && folders.Locate(own) != file)) { reason = "The chosen mesh no longer uses this skeleton."; continue; }
            try
            {
                var holder = MeshReader.Open(path, CustomSerializationFlags.SkipParsingExports);
                var data = holder.Exports.OfType<RawExport>().FirstOrDefault(item => item.GetExportClassType().ToString() == "SkeletalMesh")?.Data;
                if (Bones(holder, data) is not { } found) { reason ??= "The preview mesh has no readable skeleton."; continue; }
                body ??= found; used ??= Path.GetFileNameWithoutExtension(path); usedPackage ??= folders.PackageOf(path);
                if (MeshReader.Skinned(path, maxTriangles) is not { } skinned) { reason ??= MeshReader.HasLibrary ? "The preview mesh saved no source geometry with bone weights." : "Reading the mesh needs an installed Unreal Engine."; continue; }
                if (Enumerable.Range(0, skinned.Weights!.Length).Any(i => skinned.Weights[i] > 0 && skinned.Joints![i] >= found.Count)) { reason ??= "The preview mesh refers to unknown bones."; continue; }
                body = found; mesh = skinned; used = Path.GetFileNameWithoutExtension(path); usedPackage = folders.PackageOf(path);
                // Showing another mesh than the chosen one needs a word, a skipped preview mesh does not.
                if (pick == null || candidate == pick) reason = null;
                break;
            }
            catch (Exception error) when (error is IOException or InvalidDataException or FormatException or ArgumentException or InvalidOperationException or NullReferenceException or IndexOutOfRangeException or OverflowException) { reason ??= "The preview mesh could not be read."; }
        }
        rig = new(package, used, usedPackage, body ?? skeleton, mesh, mesh == null ? reason ?? "No mesh uses this skeleton in its folder." : reason);
        if (rigs.TryGetValue((package, usedPackage), out var known)) return known;
        saved.Add(Json(rig));
        return rigs[(package, usedPackage)] = saved.Count - 1;
    }

    static JObject Json(Rig rig)
    {
        static string Pack<T>(T[] values) where T : unmanaged => Convert.ToBase64String(MemoryMarshal.AsBytes<T>(values));
        var json = new JObject
        {
            ["skeleton"] = rig.SkeletonPackage, ["mesh"] = rig.MeshName, ["meshPackage"] = rig.MeshPackage, ["reason"] = rig.Reason, ["bones"] = new JArray(rig.Bones.Select(bone => bone.Name)),
            ["parents"] = new JArray(rig.Bones.Select(bone => bone.Parent)), ["rest"] = Pack(rig.Bones.SelectMany(bone => bone.Pose).Select(value => (float)value).ToArray()),
        };
        if (rig.Mesh is { } mesh) json["geometry"] = new JObject
        {
            ["vertexCount"] = mesh.Positions.Length / 3, ["triangleCount"] = mesh.Indices.Length / 3, ["sourceTriangles"] = mesh.SourceTriangles > 0 ? mesh.SourceTriangles : mesh.Indices.Length / 3,
            ["positions"] = Pack(mesh.Positions), ["indices"] = Pack(mesh.Indices), ["joints"] = Pack(mesh.Joints!), ["weights"] = Pack(mesh.Weights!),
        };
        return json;
    }

    static string? Soft(PropertyData? property)
    {
        var path = property switch { SoftObjectPropertyData soft => soft.Value.AssetPath, StructPropertyData { Value: [SoftObjectPathPropertyData inner, ..] } => inner.Value.AssetPath, _ => default };
        // Older versions keep the whole path in the asset name.
        var name = path.PackageName?.ToString() is { Length: > 1 } package && package != "None" ? package : path.AssetName?.ToString();
        return name is { Length: > 1 } && name[0] == '/' ? name.Split('.')[0] : null;
    }

    static Retarget Mode(PropertyData? property)
    {
        var name = property switch { BytePropertyData { ByteType: BytePropertyType.FName } value => value.EnumValue?.ToString(), EnumPropertyData value => value.Value?.ToString(), _ => null };
        return Enum.TryParse<Retarget>(name?.Split("::")[^1], out var mode) ? mode : Retarget.Animation;
    }

    /// <summary>Meshes beside a skeleton that use it, for animations that name none.</summary>
    static IEnumerable<string> Nearby(string file, string package)
    {
        var watch = System.Diagnostics.Stopwatch.StartNew(); var stem = Path.GetFileNameWithoutExtension(file).Replace("_Skeleton", "", StringComparison.OrdinalIgnoreCase);
        foreach (var candidate in Directory.EnumerateFiles(Path.GetDirectoryName(file)!, "*.uasset").Where(name => name != file).OrderByDescending(name => Path.GetFileNameWithoutExtension(name).Equals(stem, StringComparison.OrdinalIgnoreCase)).ThenBy(name => name).Take(60))
        {
            if (watch.ElapsedMilliseconds > 1500) yield break;
            var uses = false;
            try
            {
                var asset = MeshReader.Open(candidate, CustomSerializationFlags.SkipParsingExports);
                uses = asset.Exports.Any(item => item.GetExportClassType().ToString() == "SkeletalMesh") && asset.Imports.Any(import => import.ObjectName.ToString().Equals(package, StringComparison.OrdinalIgnoreCase));
            }
            catch (Exception) { /* Not a readable package. */ }
            if (uses) yield return candidate;
        }
    }

    /// <summary>
    /// Bone list and reference pose inside the native data of a skeleton or mesh. Found by its shape, because what
    /// comes before it differs by version: names with earlier parents, one unit rotation each, then a name map of equal size.
    /// </summary>
    static List<Bone>? Bones(UAsset asset, byte[]? data)
    {
        if (data == null) return null;
        var names = asset.GetNameMapIndexList(); var wide = asset.ObjectVersionUE5 >= ObjectVersionUE5.LARGE_WORLD_COORDINATES; var size = wide ? 80 : 40;
        int Int(int at) => BitConverter.ToInt32(data, at);
        string? Name(int at) { int index = Int(at), number = Int(at + 4); return index < 0 || index >= names.Count || number < 0 || number > 1 << 24 ? null : (names[index]?.Value ?? "") + (number > 0 ? "_" + (number - 1) : ""); }
        for (var start = 0; start + 24 < data.Length; start++)
        {
            var count = Int(start);
            if (count is < 1 or > MaxBones || Int(start + 12) != -1 || Name(start + 4) == null) continue;
            var at = start + 4; var bones = new List<Bone>();
            while (bones.Count < count && at + 16 <= data.Length)
            {
                var parent = Int(at + 8); var length = asset.IsFilterEditorOnly ? 0 : Int(at + 12);
                if (Name(at) is not { } name || parent >= bones.Count || parent < (bones.Count == 0 ? -1 : 0) || length is < -1024 or > 1024) break;
                at += asset.IsFilterEditorOnly ? 12 : 16 + (length < 0 ? -length * 2 : length); bones.Add(new(name, parent, []));
            }
            if (bones.Count != count || at + 8L + (long)count * size > data.Length || Int(at) != count) continue;
            at += 4;
            for (var i = 0; i < count; i++, at += size)
            {
                double Number(int index) => wide ? BitConverter.ToDouble(data, at + index * 8) : BitConverter.ToSingle(data, at + index * 4);
                double x = Number(0), y = Number(1), z = Number(2), w = Number(3); double[] pose = [Number(4), Number(5), Number(6), x, y, z, w, Number(7), Number(8), Number(9)];
                if (!pose.All(double.IsFinite) || Math.Abs(x * x + y * y + z * z + w * w - 1) > .01) break;
                bones[i] = bones[i] with { Pose = pose };
            }
            if (bones[^1].Pose.Length == 0 || Int(at) != count) continue;
            return bones;
        }
        return null;
    }
}
