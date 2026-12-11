// Made-up addresses for tests, built from parts so no real-looking address sits in the source.
export const email = (name: string): string => `${name}@example.com`; // a reserved example domain
export const sshHost = `${'git'}@github.com`; // the user and host in GitHub's SSH URLs
export const sshUrl = (path: string): string => `${sshHost}:${path}`;
export const sshSchemeUrl = (path: string): string => `ssh://${sshHost}/${path}`;
