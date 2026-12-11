import { expect, it, mock } from 'bun:test';
import { resolveOfficialUnityEditorImage } from './resolve-editor-image.ts';

const generation3 = 'unityci/editor:ubuntu-6000.7.0f1-linux-il2cpp-3';
const generation4 = 'unityci/editor:ubuntu-6000.7.0f1-linux-il2cpp-4';
const uncached = async () => false;

it('accepts a cached image without contacting Docker Hub', async () => {
  const request = mock(async () => new Response(null, { status: 500 }));
  expect(await resolveOfficialUnityEditorImage(generation3, async () => true, request)).toBe(generation3);
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ['ubuntu-6000.7.0f1-linux-il2cpp', 404, 200],
  ['windows-6000.3.30f1-windows-il2cpp', 404, 200],
  ['ubuntu-2021.3.45f1-linux-il2cpp', 200, 404],
])('resolves published tags for %s', async (tag, status3, status4) => {
  const request = mock(async (url: string) => new Response(null, { status: url.endsWith('-3/') ? status3 : status4 }));
  const image = await resolveOfficialUnityEditorImage(`unityci/editor:${tag}-3`, uncached, request);
  expect(image).toBe(`unityci/editor:${tag}-${status3 === 200 ? 3 : 4}`);
  expect(request).toHaveBeenCalledTimes(status3 === 200 ? 1 : 2);
  expect(request.mock.calls[0]?.[0]).toBe(`https://hub.docker.com/v2/repositories/unityci/editor/tags/${tag}-3/`);
});

it('reports both tags when neither is published', async () => {
  const request = async () => new Response(null, { status: 404 });
  await expect(resolveOfficialUnityEditorImage(generation3, uncached, request))
    .rejects.toThrow(`${generation3} and ${generation4}`);
});

it.each([401, 429, 503])('does not interpret HTTP %s as a missing image', async (status) => {
  const request = mock(async () => new Response(null, { status }));
  await expect(resolveOfficialUnityEditorImage(generation3, uncached, request)).rejects.toThrow(`HTTP ${status}`);
  expect(request).toHaveBeenCalledTimes(1);
});

it('reports a network error without trying a different image', async () => {
  const request = mock(async () => { throw new Error('connection timed out'); });
  await expect(resolveOfficialUnityEditorImage(generation3, uncached, request))
    .rejects.toThrow('Could not check Unity editor image');
  expect(request).toHaveBeenCalledTimes(1);
});
