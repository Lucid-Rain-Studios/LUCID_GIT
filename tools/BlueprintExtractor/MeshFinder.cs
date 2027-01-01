using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using Newtonsoft.Json.Linq;

/// <summary>
/// Skeletal meshes of a project by the skeleton they use, from the asset registry data in each file header.
/// Opening tens of thousands of files takes a while, so a search runs in slices and keeps what it learned in an index file.
/// </summary>
static class MeshFinder
{
    const int Head = 128 * 1024, MaxHeader = 4 * 1024 * 1024, MaxFiles = 400_000;
    static readonly byte[] Class = Encoding.ASCII.GetBytes("SkeletalMesh\0");
    /// <summary>Skeleton is empty for everything that is not a skeletal mesh.</summary>
    sealed record Entry(long Time, long Size, string Skeleton);

    public static JObject Find(string[] skeletons, string[] roots, PackageFolders folders, string index, double seconds)
    {
        var watch = Stopwatch.StartNew(); var known = Load(index);
        var homes = skeletons.Select(folders.Locate).OfType<string>().ToHashSet(StringComparer.OrdinalIgnoreCase);
        var near = homes.Select(file => Path.GetDirectoryName(file)!).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var files = new List<FileInfo>(); foreach (var root in roots) Walk(new DirectoryInfo(root), files);
        var entries = new ConcurrentDictionary<string, Entry>(StringComparer.OrdinalIgnoreCase); var open = new List<FileInfo>();
        foreach (var file in files)
            if (known.TryGetValue(file.FullName, out var old) && old.Time == file.LastWriteTimeUtc.Ticks && old.Size == file.Length) entries[file.FullName] = old;
            else open.Add(file);
        // Most likely places first, so that a short slice already finds the usual meshes.
        open = open.OrderBy(file => near.Contains(file.DirectoryName!) ? 0 : file.Name.StartsWith("SK", StringComparison.OrdinalIgnoreCase) ? 1 : file.FullName.Contains("mesh", StringComparison.OrdinalIgnoreCase) ? 2 : 3).ToList();
        var late = 0;
        Parallel.ForEach(Partitioner.Create(open, EnumerablePartitionerOptions.NoBuffering), new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount / 2, 2, 8) }, (file, state) =>
        {
            if (watch.Elapsed.TotalSeconds > seconds) { Interlocked.Exchange(ref late, 1); state.Stop(); return; }
            // A file that is locked or being replaced is looked at again next time.
            try { entries[file.FullName] = new(file.LastWriteTimeUtc.Ticks, file.Length, Skeleton(file.FullName) ?? ""); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        });
        if (open.Count > 0 || known.Count != entries.Count) Save(index, entries);
        var same = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        // A skeleton that was moved is still named by its old package in meshes that were not saved since.
        string? Wanted(string package)
        {
            if (same.TryGetValue(package, out var match)) return match;
            match = skeletons.FirstOrDefault(item => item.Equals(package, StringComparison.OrdinalIgnoreCase));
            if (match == null && folders.Locate(package) is { } file && homes.Contains(file)) match = skeletons.First(item => file.Equals(folders.Locate(item), StringComparison.OrdinalIgnoreCase));
            return same[package] = match;
        }
        var meshes = entries.Where(item => item.Value.Skeleton.Length > 0).Select(item => (Package: folders.PackageOf(item.Key), Skeleton: Wanted(item.Value.Skeleton)))
            .Where(item => item.Package != null && item.Skeleton != null).OrderBy(item => Path.GetFileName(item.Package), StringComparer.OrdinalIgnoreCase).ThenBy(item => item.Package, StringComparer.Ordinal);
        return new JObject { ["schemaVersion"] = 1, ["complete"] = late == 0, ["checked"] = entries.Count, ["total"] = files.Count,
            ["meshes"] = new JArray(meshes.Take(2000).Select(item => new JObject { ["package"] = item.Package, ["skeleton"] = item.Skeleton })) };
    }

    static void Walk(DirectoryInfo folder, List<FileInfo> files)
    {
        IEnumerable<FileSystemInfo> items;
        try { items = folder.EnumerateFileSystemInfos("*", new EnumerationOptions { AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = true }).ToArray(); } catch (IOException) { return; }
        foreach (var item in items)
        {
            if (files.Count >= MaxFiles) return;
            // One file per placed actor: many, and never a mesh.
            if (item is DirectoryInfo inner) { if (inner.Name is not ("__ExternalActors__" or "__ExternalObjects__")) Walk(inner, files); }
            else if (item is FileInfo file && file.Extension.Equals(".uasset", StringComparison.OrdinalIgnoreCase)) files.Add(file);
        }
    }

    /// <summary>Package of the skeleton a skeletal mesh names, or null for any other asset.</summary>
    public static string? Skeleton(string file)
    {
        using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1);
        var bytes = new byte[(int)Math.Min(Head, stream.Length)]; stream.ReadExactly(bytes);
        if (bytes.Length < 4 || BitConverter.ToUInt32(bytes) != 0x9E2A83C1 || bytes.AsSpan().IndexOf(Class) < 0) return null;
        for (var whole = false; ; whole = true)
        {
            if (Registry(bytes) is { } found) return found;
            if (whole || stream.Length <= Head) return null;
            bytes = new byte[(int)Math.Min(MaxHeader, stream.Length)]; stream.Position = 0; stream.ReadExactly(bytes);
        }
    }

    static string? Registry(byte[] bytes)
    {
        for (var from = 0; from < bytes.Length;)
        {
            var hit = bytes.AsSpan(from).IndexOf(Class); if (hit < 0) return null;
            // The class name also occurs in the name table, where no list of tags follows.
            var at = from + hit + Class.Length; from = at;
            if (!Number(bytes, ref at, out var count) || count is < 1 or > 1000) continue;
            string? skeleton = null; var valid = true;
            for (var i = 0; i < count && skeleton == null; i++)
            {
                if (Text(bytes, ref at) is not { } key || Text(bytes, ref at) is not { } value) { valid = false; break; }
                if (key == "Skeleton") skeleton = value;
            }
            if (!valid || skeleton == null) continue;
            var open = skeleton.IndexOf('\''); if (open >= 0) skeleton = skeleton[(open + 1)..].TrimEnd('\'');
            skeleton = skeleton.Trim('"').Split('.')[0];
            if (skeleton.Length > 1 && skeleton[0] == '/') return skeleton;
        }
        return null;
    }
    static bool Number(byte[] bytes, ref int at, out int value) { value = 0; if (at + 4 > bytes.Length) return false; value = BitConverter.ToInt32(bytes, at); at += 4; return true; }
    static string? Text(byte[] bytes, ref int at)
    {
        if (!Number(bytes, ref at, out var length) || length is < -500_000 or > 1_000_000) return null;
        if (length == 0) return "";
        var size = length < 0 ? -2 * length : length; if (at + size > bytes.Length) return null;
        var text = length < 0 ? Encoding.Unicode.GetString(bytes, at, size - 2) : Encoding.Latin1.GetString(bytes, at, size - 1); at += size; return text;
    }

    static Dictionary<string, Entry> Load(string index)
    {
        var known = new Dictionary<string, Entry>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (var line in File.ReadLines(index))
                if (line.Split('|', 4) is [var time, var size, var skeleton, var file] && long.TryParse(time, out var ticks) && long.TryParse(size, out var length)) known[file] = new(ticks, length, skeleton);
        }
        catch (IOException) { }
        return known;
    }
    static void Save(string index, IEnumerable<KeyValuePair<string, Entry>> entries)
    {
        // A reader that is stopped midway must not leave half an index behind.
        var part = index + "." + Environment.ProcessId;
        try { File.WriteAllLines(part, entries.Select(item => $"{item.Value.Time}|{item.Value.Size}|{item.Value.Skeleton}|{item.Key}")); File.Move(part, index, true); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
