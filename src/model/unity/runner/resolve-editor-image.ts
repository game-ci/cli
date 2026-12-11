/** Resolve an unpinned official editor image before launching Docker. */
export async function resolveOfficialUnityEditorImage(
  generation3: string,
  isLocal: (image: string) => Promise<boolean>,
  request: (url: string, options: RequestInit) => Promise<Response> = fetch,
): Promise<string> {
  const generation4 = `${generation3.slice(0, -1)}4`;

  for (const image of [generation3, generation4]) {
    if (await isLocal(image)) return image;

    const tag = image.slice('unityci/editor:'.length);
    const url = `https://hub.docker.com/v2/repositories/unityci/editor/tags/${encodeURIComponent(tag)}/`;
    let status: number;
    try {
      const response = await request(url, { signal: AbortSignal.timeout(5000) });
      status = response.status;
      await response.body?.cancel();
    } catch (error) {
      throw new Error(
        `Could not check Unity editor image ${image} on Docker Hub. Set containerRegistryImageVersion or customImage to use a known image.`,
        { cause: error },
      );
    }

    if (status === 200) return image;
    if (status !== 404) {
      throw new Error(
        `Docker Hub returned HTTP ${status} while checking ${image}. Set containerRegistryImageVersion or customImage to use a known image.`,
      );
    }
  }

  throw new Error(`Unity editor images ${generation3} and ${generation4} are unavailable on Docker Hub.`);
}
