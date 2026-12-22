namespace PolyLib.Core;

public sealed class Formatter
{
    public string FormatRecord(TextRecord record)
    {
        var key = record.Key.Trim().ToLowerInvariant();
        return $"{key}={record.Value} ({record.Weight})";
    }
}
