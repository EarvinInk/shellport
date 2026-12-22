import type { Host } from "./types";

/** A container endpoint is "local" or a host id, after `podman:` for Podman. */
const PODMAN = "podman:";

export type ContainerEngine = "docker" | "podman";

export function endpointFor(engine: ContainerEngine, place: string): string {
  return engine === "podman" ? PODMAN + place : place;
}

export function parseEndpoint(endpoint: string): { engine: ContainerEngine; place: string; label: string } {
  const podman = endpoint.startsWith(PODMAN);
  return { engine: podman ? "podman" : "docker", place: podman ? endpoint.slice(PODMAN.length) : endpoint, label: podman ? "Podman" : "Docker" };
}

export function endpointHost(endpoint: string, hosts: Host[]): Host | undefined {
  const { place } = parseEndpoint(endpoint);
  return hosts.find((h) => h.id === place);
}
