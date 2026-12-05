// Somente construções usadas pelo SQL parametrizado dos módulos de domínio.
export function mysqlQuery(sql) {
  return sql
    .replace(/<= CURRENT_TIMESTAMP\b/g, "<= CAST(CURRENT_TIMESTAMP AS CHAR)")
    .replace(/strftime\('%Y-%m-%dT%H:%M:%fZ', 'now'\)/g,
      "CONCAT(DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%dT%H:%i:%s.'), LEFT(DATE_FORMAT(UTC_TIMESTAMP(3), '%f'), 3), 'Z')")
    .replace(/COALESCE\(\?, CURRENT_TIMESTAMP\)/gi, "COALESCE(?, CAST(CURRENT_TIMESTAMP AS CHAR))")
    .replace(/\bAS TEXT\)/gi, "AS CHAR)")
    .replace(/datetime\('now',\s*'([+-]?[0-9]+) (day|minute|second|hour)s?'\)/gi,
      (_, count, unit) => `DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${count} ${unit.toUpperCase()})`)
    .replace(/datetime\('now', \?\)/g, "DATE_ADD(UTC_TIMESTAMP(), INTERVAL CAST(SUBSTRING_INDEX(?, ' ', 1) AS SIGNED) DAY)")
    .replace(/ON CONFLICT\(\w+\) DO UPDATE SET/gi, "ON DUPLICATE KEY UPDATE")
    .replace(/\bexcluded\.(\w+)/gi, "VALUES($1)")
    .replace(/typeof\(amount_cents\) = 'integer'/gi, "amount_cents = FLOOR(amount_cents)")
    .replace(/\(SELECT COUNT\(\*\) FROM json_each\(([^)]+)\)\)/gi, "JSON_LENGTH($1)")
    .replace(/json_extract\(([\w.]+), ('[^']+')\)/gi, "(JSON_UNQUOTE(JSON_EXTRACT($1, $2)) COLLATE utf8mb4_0900_bin)")
    .replace(/json_type\(([\w.]+), ('[^']+')\) = '(text|object)'/gi,
      (_, column, path, type) => `(JSON_TYPE(JSON_EXTRACT(${column}, ${path})) COLLATE utf8mb4_0900_bin) = '${type === "text" ? "STRING" : "OBJECT"}'`)
    .replace(/json_type\(([\w.]+)\) = 'object'/gi, "(JSON_TYPE($1) COLLATE utf8mb4_0900_bin) = 'OBJECT'")
    .replace(/NOT GLOB '\*\[\^([0-9A-Z-]+)\]\*'/g, "NOT REGEXP '[^$1]'")
    .replace(/\blength\(/gi, "CHAR_LENGTH(");
}
