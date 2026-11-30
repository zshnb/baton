export const shellWord = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
