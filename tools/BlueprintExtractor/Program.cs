using System.Text;
using UAssetAPI;
using UAssetAPI.UnrealTypes;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

// The Electron worker pipes use UTF-8. Windows console code pages can rewrite
// characters after JSON escaping, including turning smart quotes into delimiters.
var utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
Console.InputEncoding = utf8;
Console.OutputEncoding = utf8;

static JObject Extract(string file, bool packagesOnly)
{
    if (new FileInfo(file).Length > 256 * 1024 * 1024) throw new InvalidDataException("Asset exceeds the 256 MB limit.");
    var asset = new UAsset(file, EngineVersion.UNKNOWN, customSerializationFlags: packagesOnly ? CustomSerializationFlags.SkipLoadingExports | CustomSerializationFlags.SkipPreloadDependencyLoading : CustomSerializationFlags.SkipPreloadDependencyLoading);
    if (!packagesOnly) TaggedExportRecovery.Apply(asset);
    var document = JObject.FromObject(GraphExtractor.Extract(asset));
    document["assetReview"] = packagesOnly ? new JObject { ["family"] = "asset", ["objects"] = new JArray(), ["cooked"] = asset.IsFilterEditorOnly, ["coverage"] = new JArray("Header-only package dependency manifest."), ["packages"] = AssetExtractor.Packages(asset), ["renderPackages"] = AssetExtractor.RenderPackages(asset), ["actorNames"] = AssetExtractor.ActorNames(asset), ["actorCandidates"] = AssetExtractor.ActorCandidates(asset), ["actorCandidatesComplete"] = AssetExtractor.ActorCandidatesComplete(asset), ["packageReferencesComplete"] = AssetExtractor.PackagesComplete(asset) } : AssetExtractor.Extract(asset, document.Value<string>("assetClass") ?? "");
    if (!packagesOnly && Thumbnail(asset, document.Value<string>("assetClass") ?? "") is { } thumbnail) document["thumbnail"] = thumbnail;
    return document;
}

// The picture the editor saved with the asset. Only where it stands in for a render.
static JObject? Thumbnail(UAsset asset, string assetClass)
{
    if (assetClass.Split('.').Last() is not ("Material" or "MaterialInstanceConstant" or "StaticMesh" or "SkeletalMesh")) return null;
    var image = asset.Thumbnails?.Values.Select(item => item.CompressedImageData).FirstOrDefault(data => data is { Length: > 64 and < 1024 * 1024 });
    var mime = image switch { [0x89, 0x50, 0x4e, 0x47, ..] => "image/png", [0xff, 0xd8, 0xff, ..] => "image/jpeg", _ => null };
    return mime == null ? null : new JObject { ["mime"] = mime, ["data"] = Convert.ToBase64String(image!) };
}

if (args.Length == 1 && args[0] == "--worker")
{
    string? line;
    while ((line = Console.ReadLine()) != null)
    {
        string? id = null;
        JObject response;
        try
        {
            if (line.Length > 65536) throw new InvalidDataException("Reader request exceeds the input limit.");
            var request = JObject.Parse(line);
            id = request.Value<string>("id") ?? throw new InvalidDataException("Missing request identity.");
            string Need(string name) => request.Value<string>(name) ?? throw new InvalidDataException("Missing asset path.");
            // Replacements come from a file: their number is not bounded by the request line.
            PackageFolders Folders() => new(((JObject)request["mounts"]!).Properties().ToDictionary(item => item.Name, item => item.Value.Value<string>()!),
                request.Value<string>("replacements") is { } list ? JObject.Parse(File.ReadAllText(list)).Properties().ToDictionary(item => item.Name, item => item.Value.Value<string>()) : null);
            if (request.Value<string>("geometry") is { } geometry)
            {
                if (request.Value<string>("library") is { Length: > 0 } library) MeshReader.UseLibrary(library);
                response = new JObject { ["id"] = id, ["document"] = geometry == "level"
                    ? LevelReader.Read(Need("file"), request.Value<string>("before"), File.ReadAllLines(Need("list")), Folders(), Math.Clamp(request.Value<int>("seconds"), 1, 20), request.Value<bool>("surfaces"))
                    : geometry == "materials"
                    ? MaterialReader.Read(request["packages"]!.Values<string>().OfType<string>().Take(64).ToArray(), Folders(), Math.Clamp(request.Value<int>("size"), 64, 2048), request.Value<bool>("detail"), request.Value<bool>("files"), request["held"]?.Values<string>().OfType<string>().ToHashSet())
                    : geometry == "shapes"
                    ? MeshReader.Shapes(request["packages"]!.Values<string>().OfType<string>().Take(32).ToArray(), request["limits"]!.Values<int>().ToArray(), Folders())
                    : geometry == "animation"
                    ? AnimationReader.Read(request.Value<string>("before"), request.Value<string>("after"), Folders(), Math.Clamp(request.Value<int>("maxTriangles"), 1, 200_000),
                        (request["meshes"] as JObject)?.Properties().ToDictionary(item => item.Name, item => item.Value.Value<string>()!, StringComparer.OrdinalIgnoreCase))
                    : geometry == "animation-meshes"
                    ? MeshFinder.Find(request["skeletons"]!.Values<string>().OfType<string>().Take(8).ToArray(), request["roots"]!.Values<string>().OfType<string>().ToArray(), Folders(), Need("index"), Math.Clamp(request.Value<double>("seconds"), .1, 20))
                    : MeshReader.Surface(Need("file"), Math.Clamp(request.Value<int>("maxTriangles"), 0, 500_000)) };
            }
            else response = new JObject { ["id"] = id, ["document"] = Extract(request.Value<string>("file") ?? throw new InvalidDataException("Missing asset path."), request.Value<bool>("packagesOnly")) };
        }
        catch (Exception e) { response = new JObject { ["id"] = id, ["error"] = e.Message }; }
        Console.WriteLine(response.ToString(Formatting.None));
        Console.Out.Flush();
    }
    return 0;
}
if (args.Length is < 1 or > 2 || args.Length == 2 && args[1] != "--packages") { Console.Error.WriteLine("Usage: BlueprintExtractor <asset.uasset> [--packages] or --worker"); return 2; }
try { Console.Write(Extract(args[0], args.Length == 2).ToString(Formatting.None)); return 0; }
catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
