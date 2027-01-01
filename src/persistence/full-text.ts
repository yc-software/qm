export function ftsAnyWordSql(queryParam: string): string {
  return `(SELECT string_agg(array_to_tsvector(ARRAY[w])::text, ' | ')::tsquery
    FROM unnest(tsvector_to_array(to_tsvector('english', ${queryParam}))) AS w)`;
}
