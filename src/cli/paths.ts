/** One SQLite database per workspace, named by the workspace UUID. */
export function workspaceStoreFilename(workspaceId: string): string {
  return `${workspaceId.replace(/^urn:uuid:/i, '')}.sqlite`
}
