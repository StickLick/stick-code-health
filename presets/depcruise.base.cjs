/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Avoid circular dependencies between modules.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-orphans',
      severity: 'warn',
      comment: 'Module is not imported by any other module.',
      from: {
        orphan: true,
        pathNot: [
          '(^|/)\\.[^/]+\\.(js|cjs|mjs|ts|json)$',
          '\\.d\\.ts$',
          '(^|/)tsconfig\\.json$',
          '(^|/)package\\.json$',
          '(^|/)index\\.(js|jsx|ts|tsx|mjs|cjs)$',
          '(^|/)main\\.(js|jsx|ts|tsx|mjs|cjs)$',
          '(^|/)cli\\.(js|ts|mjs|cjs)$',
          '(^|/)adapter\\.(js|ts|mjs|cjs)$',
          '(__tests__|\\.test\\.|\\.spec\\.)',
        ],
      },
      to: {},
    },
    {
      name: 'core-no-ui',
      severity: 'error',
      comment: 'Core/domain/sim logic must not import UI, view, or render modules.',
      from: { path: '(^|/)(core|domain|sim|model|game)/' },
      to: { path: '(^|/)(ui|views|components|pages|render)/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(\\.[^/]+|dist|build|coverage|out|android|ios|dist-bundles|node_modules)/|\\.(min|bundle)\\.(js|mjs|cjs)$' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
