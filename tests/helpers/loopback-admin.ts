/** Route fixtures that supply storage methods without mounting a real service. */
export const loopbackAdmin = {
  authMode: 'none',
  canAccessDocument: async () => true,
  canAccessBase: async () => true,
  filterDocuments: async (_user: unknown, documents: unknown[]) => documents,
  auth: {
    authenticate: () => ({
      id: 'local-admin', name: 'Local admin', kind: 'local', groups: [],
      permissions: ['read', 'settings', 'sync', 'models', 'policy'],
    }),
  },
} as const
