export function isProjectFileLink(href: string): boolean {
  return /^file:\/\//i.test(href)
    || (href !== "" && !/^(?:#|\/\/|[a-z][a-z\d+.-]*:)/i.test(href))
    || /^[\w.-]+\.[\w.-]+:\d+(?::\d+)?$/.test(href);
}
