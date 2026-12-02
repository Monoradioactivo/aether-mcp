import { CI_TEMPLATES, UPSTREAM } from "./upstream.generated";

export interface CiResource {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
  file: keyof typeof CI_TEMPLATES;
  provider: string;
  destination: string;
  secretHint: string;
}

export const CANONICAL_TEMPLATES_URL = `https://github.com/${UPSTREAM.cli.repository}/tree/${UPSTREAM.cli.tag}/examples/ci`;

export const CI_RESOURCES: readonly CiResource[] = [
  {
    uri: "aether://ci/gitlab-ci.yml",
    name: "gitlab-ci.yml",
    title: "GitLab CI template",
    description: "GitLab CI pipeline that releases an Aether OTA update to Staging, and to Production on a manual job.",
    mimeType: "application/yaml",
    file: "gitlab-ci.yml",
    provider: "gitlab",
    destination: ".gitlab-ci.yml",
    secretHint: "a masked, protected CI/CD variable named AETHER_API_KEY",
  },
  {
    uri: "aether://ci/circleci-config.yml",
    name: "circleci-config.yml",
    title: "CircleCI template",
    description: "CircleCI configuration that releases an Aether OTA update.",
    mimeType: "application/yaml",
    file: "circleci-config.yml",
    provider: "circleci",
    destination: ".circleci/config.yml",
    secretHint: "an AETHER_API_KEY variable in the CircleCI context the job uses",
  },
  {
    uri: "aether://ci/Jenkinsfile",
    name: "Jenkinsfile",
    title: "Jenkins template",
    description: "Jenkins declarative pipeline that releases an Aether OTA update.",
    mimeType: "text/plain",
    file: "Jenkinsfile",
    provider: "jenkins",
    destination: "Jenkinsfile",
    secretHint: "a Secret Text credential with the id aether-api-key",
  },
  {
    uri: "aether://ci/bitrise.yml",
    name: "bitrise.yml",
    title: "Bitrise template",
    description: "Bitrise workflow that releases an Aether OTA update.",
    mimeType: "application/yaml",
    file: "bitrise.yml",
    provider: "bitrise",
    destination: "bitrise.yml",
    secretHint: "a Bitrise Secret named AETHER_API_KEY",
  },
];

const BY_URI = new Map(CI_RESOURCES.map((resource) => [resource.uri, resource]));

export function listResources(): Array<Omit<CiResource, "file" | "provider" | "destination" | "secretHint">> {
  return CI_RESOURCES.map(({ uri, name, title, description, mimeType }) => ({ uri, name, title, description, mimeType }));
}

export function readResource(uri: string): { uri: string; mimeType: string; text: string } | null {
  const resource = BY_URI.get(uri);
  return resource ? { uri: resource.uri, mimeType: resource.mimeType, text: CI_TEMPLATES[resource.file] } : null;
}
