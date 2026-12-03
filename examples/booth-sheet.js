import { Muxer, ArrayBufferTarget } from '../src/index.js';

const dummy = new Uint8Array([1]);

function line(name, fill) {
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'cross-track-offset',
    video: { codec: 'avc', width: 2, height: 2 },
    audio: { codec: 'aac', numberOfChannels: 1, sampleRate: 48000 },
  });
  fill(muxer);
  if (typeof muxer.bothMs !== 'function') {
    console.log(name + ' both missing');
    return;
  }
  console.log(name + ' ' + muxer.bothMs());
}

line('late', (muxer) => {
  muxer.addVideoChunkRaw(dummy, 'key', 0, 1000000);
  muxer.addAudioChunkRaw(dummy, 'key', 400000, 1000000);
});

line('hole', (muxer) => {
  muxer.addVideoChunkRaw(dummy, 'key', 0, 200000);
  muxer.addVideoChunkRaw(dummy, 'key', 800000, 200000);
  muxer.addAudioChunkRaw(dummy, 'key', 0, 1000000);
});

line('pile', (muxer) => {
  muxer.addVideoChunkRaw(dummy, 'key', 0, 500000);
  muxer.addVideoChunkRaw(dummy, 'key', 300000, 500000);
  muxer.addAudioChunkRaw(dummy, 'key', 200000, 200000);
});

line('bend', (muxer) => {
  muxer.addVideoChunkRaw(dummy, 'key', 500000, 1000000, undefined, 500000);
  muxer.addAudioChunkRaw(dummy, 'key', 0, 1000000);
});
