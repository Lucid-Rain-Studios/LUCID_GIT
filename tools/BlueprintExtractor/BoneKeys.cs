using Newtonsoft.Json.Linq;
using UAssetAPI.ExportTypes;
using UAssetAPI.PropertyTypes.Objects;
using UAssetAPI.PropertyTypes.Structs;

/// <summary>Saved bone keys of an animation sequence, as they appear in an asset document.</summary>
static class BoneKeys
{
    const string Tracks = "TransformParameterNamesAndCurves";
    const int MaxListedKeys = 100_000;
    /// <summary>
    /// Bone keys of a long animation as a count and fingerprint per channel, or null when they are few enough to list.
    /// Listing every key of a long cinematic takes gigabytes and longer than a review may wait.
    /// </summary>
    internal static JArray? Summary(NormalExport export, Func<PropertyData, JToken> saved)
    {
        if (export[Tracks] is not ArrayPropertyData { Value: { } entries }) return null;
        var tracks = entries.OfType<StructPropertyData>().ToList();
        if (tracks.Count != entries.Length || tracks.Sum(track => track.Value.Sum(property => (long)Keys(property))) <= MaxListedKeys) return null;
        return new JArray(tracks.Select(track =>
        {
            var fields = new JObject();
            foreach (var property in track.Value)
                fields[property.ArrayIndex == 0 && track.Value.Count(other => other.Name.Equals(property.Name)) == 1 ? property.Name.ToString() : $"{property.Name}[{property.ArrayIndex}]"] = Channel(property) ?? saved(property);
            return fields;
        }));
        static PropertyData Inner(PropertyData property) => property is StructPropertyData { Value: [var inner, ..] } ? inner : property;
        static int Keys(PropertyData property) => Inner(property) switch { MovieSceneFloatChannelPropertyData { Value: { } value } => value.Times.Length, MovieSceneDoubleChannelPropertyData { Value: { } value } => value.Times.Length, _ => 0 };
        static JObject? Channel(PropertyData property) => Inner(property) switch
        {
            MovieSceneFloatChannelPropertyData { Value: { } value } => Describe(value, (writer, item) => writer.Write(item)),
            MovieSceneDoubleChannelPropertyData { Value: { } value } => Describe(value, (writer, item) => writer.Write(item)),
            _ => null,
        };
        static JObject Describe<T>(FMovieSceneChannel<T> value, Action<BinaryWriter, T> number)
        {
            using var bytes = new MemoryStream(); using var writer = new BinaryWriter(bytes);
            writer.Write((byte)value.PreInfinityExtrap); writer.Write((byte)value.PostInfinityExtrap); writer.Write(value.bHasDefaultValue); number(writer, value.DefaultValue); writer.Write(value.bShowCurve);
            writer.Write(value.TickResolution.Numerator); writer.Write(value.TickResolution.Denominator);
            writer.Write(value.Times.Length); foreach (var time in value.Times) writer.Write(time.Value);
            foreach (var key in value.Values)
            {
                number(writer, key.Value); writer.Write((byte)key.InterpMode); writer.Write((byte)key.TangentMode);
                writer.Write(key.Tangent.ArriveTangent); writer.Write(key.Tangent.LeaveTangent); writer.Write(key.Tangent.ArriveTangentWeight); writer.Write(key.Tangent.LeaveTangentWeight); writer.Write((byte)key.Tangent.TangentWeightMode);
            }
            writer.Flush();
            return new JObject { ["Keys"] = value.Times.Length, ["Fingerprint"] = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes.GetBuffer().AsSpan(0, (int)bytes.Length)))[..16] };
        }
    }
    internal static bool IsTracks(PropertyData property) => property.Name.ToString() == Tracks;
}
