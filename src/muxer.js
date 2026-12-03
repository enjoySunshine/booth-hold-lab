import { free, ftyp, mdat, mfra, moof, moov } from "./box.js";
import { deepClone, intoTimescale, last } from "./misc.js";
import { ArrayBufferTarget, FileSystemWritableFileStreamTarget, StreamTarget, Target } from "./target.js";
import {
  ArrayBufferTargetWriter,
  StreamTargetWriter,
  FileSystemWritableFileStreamTargetWriter
} from "./writer.js";
const GLOBAL_TIMESCALE = 1e3;
const SUPPORTED_VIDEO_CODECS = ["avc", "hevc", "vp9", "av1"];
const SUPPORTED_AUDIO_CODECS = ["aac", "opus"];
const TIMESTAMP_OFFSET = 2082844800;
const FIRST_TIMESTAMP_BEHAVIORS = ["strict", "offset", "cross-track-offset"];
class Muxer {
  #options;
  #writer;
  #ftypSize;
  #mdat;
  #videoTrack = null;
  #audioTrack = null;
  #creationTime = Math.floor(Date.now() / 1e3) + TIMESTAMP_OFFSET;
  #finalizedChunks = [];
  // Fields for fragmented MP4:
  #nextFragmentNumber = 1;
  #videoSampleQueue = [];
  #audioSampleQueue = [];
  #finalized = false;
  constructor(options) {
    this.#validateOptions(options);
    options.video = deepClone(options.video);
    options.audio = deepClone(options.audio);
    options.fastStart = deepClone(options.fastStart);
    this.target = options.target;
    this.#options = {
      firstTimestampBehavior: "strict",
      ...options
    };
    if (options.target instanceof ArrayBufferTarget) {
      this.#writer = new ArrayBufferTargetWriter(options.target);
    } else if (options.target instanceof StreamTarget) {
      this.#writer = new StreamTargetWriter(options.target);
    } else if (options.target instanceof FileSystemWritableFileStreamTarget) {
      this.#writer = new FileSystemWritableFileStreamTargetWriter(options.target);
    } else {
      throw new Error(`Invalid target: ${options.target}`);
    }
    this.#prepareTracks();
    this.#writeHeader();
  }
  #validateOptions(options) {
    if (typeof options !== "object") {
      throw new TypeError("The muxer requires an options object to be passed to its constructor.");
    }
    if (!(options.target instanceof Target)) {
      throw new TypeError("The target must be provided and an instance of Target.");
    }
    if (options.video) {
      if (!SUPPORTED_VIDEO_CODECS.includes(options.video.codec)) {
        throw new TypeError(`Unsupported video codec: ${options.video.codec}`);
      }
      if (!Number.isInteger(options.video.width) || options.video.width <= 0) {
        throw new TypeError(`Invalid video width: ${options.video.width}. Must be a positive integer.`);
      }
      if (!Number.isInteger(options.video.height) || options.video.height <= 0) {
        throw new TypeError(`Invalid video height: ${options.video.height}. Must be a positive integer.`);
      }
      const videoRotation = options.video.rotation;
      if (typeof videoRotation === "number" && ![0, 90, 180, 270].includes(videoRotation)) {
        throw new TypeError(`Invalid video rotation: ${videoRotation}. Has to be 0, 90, 180 or 270.`);
      } else if (Array.isArray(videoRotation) && (videoRotation.length !== 9 || videoRotation.some((value) => typeof value !== "number"))) {
        throw new TypeError(`Invalid video transformation matrix: ${videoRotation.join()}`);
      }
      if (options.video.frameRate !== void 0 && (!Number.isInteger(options.video.frameRate) || options.video.frameRate <= 0)) {
        throw new TypeError(
          `Invalid video frame rate: ${options.video.frameRate}. Must be a positive integer.`
        );
      }
    }
    if (options.audio) {
      if (!SUPPORTED_AUDIO_CODECS.includes(options.audio.codec)) {
        throw new TypeError(`Unsupported audio codec: ${options.audio.codec}`);
      }
      if (!Number.isInteger(options.audio.numberOfChannels) || options.audio.numberOfChannels <= 0) {
        throw new TypeError(
          `Invalid number of audio channels: ${options.audio.numberOfChannels}. Must be a positive integer.`
        );
      }
      if (!Number.isInteger(options.audio.sampleRate) || options.audio.sampleRate <= 0) {
        throw new TypeError(
          `Invalid audio sample rate: ${options.audio.sampleRate}. Must be a positive integer.`
        );
      }
    }
    if (options.firstTimestampBehavior && !FIRST_TIMESTAMP_BEHAVIORS.includes(options.firstTimestampBehavior)) {
      throw new TypeError(`Invalid first timestamp behavior: ${options.firstTimestampBehavior}`);
    }
    if (typeof options.fastStart === "object") {
      if (options.video) {
        if (options.fastStart.expectedVideoChunks === void 0) {
          throw new TypeError(`'fastStart' is an object but is missing property 'expectedVideoChunks'.`);
        } else if (!Number.isInteger(options.fastStart.expectedVideoChunks) || options.fastStart.expectedVideoChunks < 0) {
          throw new TypeError(`'expectedVideoChunks' must be a non-negative integer.`);
        }
      }
      if (options.audio) {
        if (options.fastStart.expectedAudioChunks === void 0) {
          throw new TypeError(`'fastStart' is an object but is missing property 'expectedAudioChunks'.`);
        } else if (!Number.isInteger(options.fastStart.expectedAudioChunks) || options.fastStart.expectedAudioChunks < 0) {
          throw new TypeError(`'expectedAudioChunks' must be a non-negative integer.`);
        }
      }
    } else if (![false, "in-memory", "fragmented"].includes(options.fastStart)) {
      throw new TypeError(`'fastStart' option must be false, 'in-memory', 'fragmented' or an object.`);
    }
    if (options.minFragmentDuration !== void 0 && (!Number.isFinite(options.minFragmentDuration) || options.minFragmentDuration < 0)) {
      throw new TypeError(`'minFragmentDuration' must be a non-negative number.`);
    }
  }
  #writeHeader() {
    this.#writer.writeBox(ftyp({
      holdsAvc: this.#options.video?.codec === "avc",
      fragmented: this.#options.fastStart === "fragmented"
    }));
    this.#ftypSize = this.#writer.pos;
    if (this.#options.fastStart === "in-memory") {
      this.#mdat = mdat(false);
    } else if (this.#options.fastStart === "fragmented") {
    } else {
      if (typeof this.#options.fastStart === "object") {
        let moovSizeUpperBound = this.#computeMoovSizeUpperBound();
        this.#writer.seek(this.#writer.pos + moovSizeUpperBound);
      }
      this.#mdat = mdat(true);
      this.#writer.writeBox(this.#mdat);
    }
    this.#maybeFlushStreamingTargetWriter();
  }
  #computeMoovSizeUpperBound() {
    if (typeof this.#options.fastStart !== "object") return;
    let upperBound = 0;
    let sampleCounts = [
      this.#options.fastStart.expectedVideoChunks,
      this.#options.fastStart.expectedAudioChunks
    ];
    for (let n of sampleCounts) {
      if (!n) continue;
      upperBound += (4 + 4) * Math.ceil(2 / 3 * n);
      upperBound += 4 * n;
      upperBound += (4 + 4 + 4) * Math.ceil(2 / 3 * n);
      upperBound += 4 * n;
      upperBound += 8 * n;
    }
    upperBound += 4096;
    return upperBound;
  }
  #prepareTracks() {
    if (this.#options.video) {
      this.#videoTrack = {
        id: 1,
        info: {
          type: "video",
          codec: this.#options.video.codec,
          width: this.#options.video.width,
          height: this.#options.video.height,
          rotation: this.#options.video.rotation ?? 0,
          decoderConfig: null
        },
        // The fallback contains many common frame rates as factors
        timescale: this.#options.video.frameRate ?? 57600,
        samples: [],
        finalizedChunks: [],
        currentChunk: null,
        firstDecodeTimestamp: void 0,
        lastDecodeTimestamp: -1,
        timeToSampleTable: [],
        compositionTimeOffsetTable: [],
        lastTimescaleUnits: null,
        lastSample: null,
        compactlyCodedChunkTable: []
      };
    }
    if (this.#options.audio) {
      this.#audioTrack = {
        id: this.#options.video ? 2 : 1,
        info: {
          type: "audio",
          codec: this.#options.audio.codec,
          numberOfChannels: this.#options.audio.numberOfChannels,
          sampleRate: this.#options.audio.sampleRate,
          decoderConfig: null
        },
        timescale: this.#options.audio.sampleRate,
        samples: [],
        finalizedChunks: [],
        currentChunk: null,
        firstDecodeTimestamp: void 0,
        lastDecodeTimestamp: -1,
        timeToSampleTable: [],
        compositionTimeOffsetTable: [],
        lastTimescaleUnits: null,
        lastSample: null,
        compactlyCodedChunkTable: []
      };
      if (this.#options.audio.codec === "aac") {
        let guessedCodecPrivate = this.#generateMpeg4AudioSpecificConfig(
          2,
          // Object type for AAC-LC, since it's the most common
          this.#options.audio.sampleRate,
          this.#options.audio.numberOfChannels
        );
        this.#audioTrack.info.decoderConfig = {
          codec: this.#options.audio.codec,
          description: guessedCodecPrivate,
          numberOfChannels: this.#options.audio.numberOfChannels,
          sampleRate: this.#options.audio.sampleRate
        };
      }
    }
  }
  #generateMpeg4AudioSpecificConfig(objectType, sampleRate, numberOfChannels) {
    let frequencyIndices = [96e3, 88200, 64e3, 48e3, 44100, 32e3, 24e3, 22050, 16e3, 12e3, 11025, 8e3, 7350];
    let frequencyIndex = frequencyIndices.indexOf(sampleRate);
    let channelConfig = numberOfChannels;
    let configBits = "";
    configBits += objectType.toString(2).padStart(5, "0");
    configBits += frequencyIndex.toString(2).padStart(4, "0");
    if (frequencyIndex === 15) configBits += sampleRate.toString(2).padStart(24, "0");
    configBits += channelConfig.toString(2).padStart(4, "0");
    let paddingLength = Math.ceil(configBits.length / 8) * 8;
    configBits = configBits.padEnd(paddingLength, "0");
    let configBytes = new Uint8Array(configBits.length / 8);
    for (let i = 0; i < configBits.length; i += 8) {
      configBytes[i / 8] = parseInt(configBits.slice(i, i + 8), 2);
    }
    return configBytes;
  }
  addVideoChunk(sample, meta, timestamp, compositionTimeOffset) {
    if (!(sample instanceof EncodedVideoChunk)) {
      throw new TypeError("addVideoChunk's first argument (sample) must be of type EncodedVideoChunk.");
    }
    if (meta && typeof meta !== "object") {
      throw new TypeError("addVideoChunk's second argument (meta), when provided, must be an object.");
    }
    if (timestamp !== void 0 && (!Number.isFinite(timestamp) || timestamp < 0)) {
      throw new TypeError(
        "addVideoChunk's third argument (timestamp), when provided, must be a non-negative real number."
      );
    }
    if (compositionTimeOffset !== void 0 && !Number.isFinite(compositionTimeOffset)) {
      throw new TypeError(
        "addVideoChunk's fourth argument (compositionTimeOffset), when provided, must be a real number."
      );
    }
    let data = new Uint8Array(sample.byteLength);
    sample.copyTo(data);
    this.addVideoChunkRaw(
      data,
      sample.type,
      timestamp ?? sample.timestamp,
      sample.duration,
      meta,
      compositionTimeOffset
    );
  }
  addVideoChunkRaw(data, type, timestamp, duration, meta, compositionTimeOffset) {
    if (!(data instanceof Uint8Array)) {
      throw new TypeError("addVideoChunkRaw's first argument (data) must be an instance of Uint8Array.");
    }
    if (type !== "key" && type !== "delta") {
      throw new TypeError("addVideoChunkRaw's second argument (type) must be either 'key' or 'delta'.");
    }
    if (!Number.isFinite(timestamp) || timestamp < 0) {
      throw new TypeError("addVideoChunkRaw's third argument (timestamp) must be a non-negative real number.");
    }
    if (!Number.isFinite(duration) || duration < 0) {
      throw new TypeError("addVideoChunkRaw's fourth argument (duration) must be a non-negative real number.");
    }
    if (meta && typeof meta !== "object") {
      throw new TypeError("addVideoChunkRaw's fifth argument (meta), when provided, must be an object.");
    }
    if (compositionTimeOffset !== void 0 && !Number.isFinite(compositionTimeOffset)) {
      throw new TypeError(
        "addVideoChunkRaw's sixth argument (compositionTimeOffset), when provided, must be a real number."
      );
    }
    this.#ensureNotFinalized();
    if (!this.#options.video) throw new Error("No video track declared.");
    if (typeof this.#options.fastStart === "object" && this.#videoTrack.samples.length === this.#options.fastStart.expectedVideoChunks) {
      throw new Error(`Cannot add more video chunks than specified in 'fastStart' (${this.#options.fastStart.expectedVideoChunks}).`);
    }
    let videoSample = this.#createSampleForTrack(
      this.#videoTrack,
      data,
      type,
      timestamp,
      duration,
      meta,
      compositionTimeOffset
    );
    if (this.#options.fastStart === "fragmented" && this.#audioTrack) {
      while (this.#audioSampleQueue.length > 0 && this.#audioSampleQueue[0].decodeTimestamp <= videoSample.decodeTimestamp) {
        let audioSample = this.#audioSampleQueue.shift();
        this.#addSampleToTrack(this.#audioTrack, audioSample);
      }
      if (videoSample.decodeTimestamp <= this.#audioTrack.lastDecodeTimestamp) {
        this.#addSampleToTrack(this.#videoTrack, videoSample);
      } else {
        this.#videoSampleQueue.push(videoSample);
      }
    } else {
      this.#addSampleToTrack(this.#videoTrack, videoSample);
    }
  }
  addAudioChunk(sample, meta, timestamp) {
    if (!(sample instanceof EncodedAudioChunk)) {
      throw new TypeError("addAudioChunk's first argument (sample) must be of type EncodedAudioChunk.");
    }
    if (meta && typeof meta !== "object") {
      throw new TypeError("addAudioChunk's second argument (meta), when provided, must be an object.");
    }
    if (timestamp !== void 0 && (!Number.isFinite(timestamp) || timestamp < 0)) {
      throw new TypeError(
        "addAudioChunk's third argument (timestamp), when provided, must be a non-negative real number."
      );
    }
    let data = new Uint8Array(sample.byteLength);
    sample.copyTo(data);
    this.addAudioChunkRaw(data, sample.type, timestamp ?? sample.timestamp, sample.duration, meta);
  }
  addAudioChunkRaw(data, type, timestamp, duration, meta) {
    if (!(data instanceof Uint8Array)) {
      throw new TypeError("addAudioChunkRaw's first argument (data) must be an instance of Uint8Array.");
    }
    if (type !== "key" && type !== "delta") {
      throw new TypeError("addAudioChunkRaw's second argument (type) must be either 'key' or 'delta'.");
    }
    if (!Number.isFinite(timestamp) || timestamp < 0) {
      throw new TypeError("addAudioChunkRaw's third argument (timestamp) must be a non-negative real number.");
    }
    if (!Number.isFinite(duration) || duration < 0) {
      throw new TypeError("addAudioChunkRaw's fourth argument (duration) must be a non-negative real number.");
    }
    if (meta && typeof meta !== "object") {
      throw new TypeError("addAudioChunkRaw's fifth argument (meta), when provided, must be an object.");
    }
    this.#ensureNotFinalized();
    if (!this.#options.audio) throw new Error("No audio track declared.");
    if (typeof this.#options.fastStart === "object" && this.#audioTrack.samples.length === this.#options.fastStart.expectedAudioChunks) {
      throw new Error(`Cannot add more audio chunks than specified in 'fastStart' (${this.#options.fastStart.expectedAudioChunks}).`);
    }
    let audioSample = this.#createSampleForTrack(this.#audioTrack, data, type, timestamp, duration, meta);
    if (this.#options.fastStart === "fragmented" && this.#videoTrack) {
      while (this.#videoSampleQueue.length > 0 && this.#videoSampleQueue[0].decodeTimestamp <= audioSample.decodeTimestamp) {
        let videoSample = this.#videoSampleQueue.shift();
        this.#addSampleToTrack(this.#videoTrack, videoSample);
      }
      if (audioSample.decodeTimestamp <= this.#videoTrack.lastDecodeTimestamp) {
        this.#addSampleToTrack(this.#audioTrack, audioSample);
      } else {
        this.#audioSampleQueue.push(audioSample);
      }
    } else {
      this.#addSampleToTrack(this.#audioTrack, audioSample);
    }
  }
  #createSampleForTrack(track, data, type, timestamp, duration, meta, compositionTimeOffset) {
    let presentationTimestampInSeconds = timestamp / 1e6;
    let decodeTimestampInSeconds = (timestamp - (compositionTimeOffset ?? 0)) / 1e6;
    let durationInSeconds = duration / 1e6;
    let adjusted = this.#validateTimestamp(presentationTimestampInSeconds, decodeTimestampInSeconds, track);
    presentationTimestampInSeconds = adjusted.presentationTimestamp;
    decodeTimestampInSeconds = adjusted.decodeTimestamp;
    if (meta?.decoderConfig) {
      if (track.info.decoderConfig === null) {
        track.info.decoderConfig = meta.decoderConfig;
      } else {
        Object.assign(track.info.decoderConfig, meta.decoderConfig);
      }
    }
    let sample = {
      presentationTimestamp: presentationTimestampInSeconds,
      decodeTimestamp: decodeTimestampInSeconds,
      duration: durationInSeconds,
      data,
      size: data.byteLength,
      type,
      // Will be refined once the next sample comes in
      timescaleUnitsToNextSample: intoTimescale(durationInSeconds, track.timescale)
    };
    return sample;
  }
  #addSampleToTrack(track, sample) {
    if (this.#options.fastStart !== "fragmented") {
      track.samples.push(sample);
    }
    const sampleCompositionTimeOffset = intoTimescale(sample.presentationTimestamp - sample.decodeTimestamp, track.timescale);
    if (track.lastTimescaleUnits !== null) {
      let timescaleUnits = intoTimescale(sample.decodeTimestamp, track.timescale, false);
      let delta = Math.round(timescaleUnits - track.lastTimescaleUnits);
      track.lastTimescaleUnits += delta;
      track.lastSample.timescaleUnitsToNextSample = delta;
      if (this.#options.fastStart !== "fragmented") {
        let lastTableEntry = last(track.timeToSampleTable);
        if (lastTableEntry.sampleCount === 1) {
          lastTableEntry.sampleDelta = delta;
          lastTableEntry.sampleCount++;
        } else if (lastTableEntry.sampleDelta === delta) {
          lastTableEntry.sampleCount++;
        } else {
          lastTableEntry.sampleCount--;
          track.timeToSampleTable.push({
            sampleCount: 2,
            sampleDelta: delta
          });
        }
        const lastCompositionTimeOffsetTableEntry = last(track.compositionTimeOffsetTable);
        if (lastCompositionTimeOffsetTableEntry.sampleCompositionTimeOffset === sampleCompositionTimeOffset) {
          lastCompositionTimeOffsetTableEntry.sampleCount++;
        } else {
          track.compositionTimeOffsetTable.push({
            sampleCount: 1,
            sampleCompositionTimeOffset
          });
        }
      }
    } else {
      track.lastTimescaleUnits = 0;
      if (this.#options.fastStart !== "fragmented") {
        track.timeToSampleTable.push({
          sampleCount: 1,
          sampleDelta: intoTimescale(sample.duration, track.timescale)
        });
        track.compositionTimeOffsetTable.push({
          sampleCount: 1,
          sampleCompositionTimeOffset
        });
      }
    }
    track.lastSample = sample;
    let beginNewChunk = false;
    if (!track.currentChunk) {
      beginNewChunk = true;
    } else {
      let currentChunkDuration = sample.presentationTimestamp - track.currentChunk.startTimestamp;
      if (this.#options.fastStart === "fragmented") {
        let mostImportantTrack = this.#videoTrack ?? this.#audioTrack;
        const chunkDuration = this.#options.minFragmentDuration ?? 1;
        if (track === mostImportantTrack && sample.type === "key" && currentChunkDuration >= chunkDuration) {
          beginNewChunk = true;
          this.#finalizeFragment();
        }
      } else {
        beginNewChunk = currentChunkDuration >= 0.5;
      }
    }
    if (beginNewChunk) {
      if (track.currentChunk) {
        this.#finalizeCurrentChunk(track);
      }
      track.currentChunk = {
        startTimestamp: sample.presentationTimestamp,
        samples: []
      };
    }
    track.currentChunk.samples.push(sample);
  }
  #validateTimestamp(presentationTimestamp, decodeTimestamp, track) {
    const strictTimestampBehavior = this.#options.firstTimestampBehavior === "strict";
    const noLastDecodeTimestamp = track.lastDecodeTimestamp === -1;
    const timestampNonZero = decodeTimestamp !== 0;
    if (strictTimestampBehavior && noLastDecodeTimestamp && timestampNonZero) {
      throw new Error(
        `The first chunk for your media track must have a timestamp of 0 (received DTS=${decodeTimestamp}).Non-zero first timestamps are often caused by directly piping frames or audio data from a MediaStreamTrack into the encoder. Their timestamps are typically relative to the age of thedocument, which is probably what you want.

If you want to offset all timestamps of a track such that the first one is zero, set firstTimestampBehavior: 'offset' in the options.
`
      );
    } else if (this.#options.firstTimestampBehavior === "offset" || this.#options.firstTimestampBehavior === "cross-track-offset") {
      if (track.firstDecodeTimestamp === void 0) {
        track.firstDecodeTimestamp = decodeTimestamp;
      }
      let baseDecodeTimestamp;
      if (this.#options.firstTimestampBehavior === "offset") {
        baseDecodeTimestamp = track.firstDecodeTimestamp;
      } else {
        baseDecodeTimestamp = Math.min(
          this.#videoTrack?.firstDecodeTimestamp ?? Infinity,
          this.#audioTrack?.firstDecodeTimestamp ?? Infinity
        );
      }
      decodeTimestamp -= baseDecodeTimestamp;
      presentationTimestamp -= baseDecodeTimestamp;
    }
    if (decodeTimestamp < track.lastDecodeTimestamp) {
      throw new Error(
        `Timestamps must be monotonically increasing (DTS went from ${track.lastDecodeTimestamp * 1e6} to ${decodeTimestamp * 1e6}).`
      );
    }
    track.lastDecodeTimestamp = decodeTimestamp;
    return { presentationTimestamp, decodeTimestamp };
  }
  #finalizeCurrentChunk(track) {
    if (this.#options.fastStart === "fragmented") {
      throw new Error("Can't finalize individual chunks if 'fastStart' is set to 'fragmented'.");
    }
    if (!track.currentChunk) return;
    track.finalizedChunks.push(track.currentChunk);
    this.#finalizedChunks.push(track.currentChunk);
    if (track.compactlyCodedChunkTable.length === 0 || last(track.compactlyCodedChunkTable).samplesPerChunk !== track.currentChunk.samples.length) {
      track.compactlyCodedChunkTable.push({
        firstChunk: track.finalizedChunks.length,
        // 1-indexed
        samplesPerChunk: track.currentChunk.samples.length
      });
    }
    if (this.#options.fastStart === "in-memory") {
      track.currentChunk.offset = 0;
      return;
    }
    track.currentChunk.offset = this.#writer.pos;
    for (let sample of track.currentChunk.samples) {
      this.#writer.write(sample.data);
      sample.data = null;
    }
    this.#maybeFlushStreamingTargetWriter();
  }
  #finalizeFragment(flushStreamingWriter = true) {
    if (this.#options.fastStart !== "fragmented") {
      throw new Error("Can't finalize a fragment unless 'fastStart' is set to 'fragmented'.");
    }
    let tracks = [this.#videoTrack, this.#audioTrack].filter((track) => track && track.currentChunk);
    if (tracks.length === 0) return;
    let fragmentNumber = this.#nextFragmentNumber++;
    if (fragmentNumber === 1) {
      let movieBox = moov(tracks, this.#creationTime, true);
      this.#writer.writeBox(movieBox);
    }
    let moofOffset = this.#writer.pos;
    let moofBox = moof(fragmentNumber, tracks);
    this.#writer.writeBox(moofBox);
    {
      let mdatBox = mdat(false);
      let totalTrackSampleSize = 0;
      for (let track of tracks) {
        for (let sample of track.currentChunk.samples) {
          totalTrackSampleSize += sample.size;
        }
      }
      let mdatSize = this.#writer.measureBox(mdatBox) + totalTrackSampleSize;
      if (mdatSize >= 2 ** 32) {
        mdatBox.largeSize = true;
        mdatSize = this.#writer.measureBox(mdatBox) + totalTrackSampleSize;
      }
      mdatBox.size = mdatSize;
      this.#writer.writeBox(mdatBox);
    }
    for (let track of tracks) {
      track.currentChunk.offset = this.#writer.pos;
      track.currentChunk.moofOffset = moofOffset;
      for (let sample of track.currentChunk.samples) {
        this.#writer.write(sample.data);
        sample.data = null;
      }
    }
    let endPos = this.#writer.pos;
    this.#writer.seek(this.#writer.offsets.get(moofBox));
    let newMoofBox = moof(fragmentNumber, tracks);
    this.#writer.writeBox(newMoofBox);
    this.#writer.seek(endPos);
    for (let track of tracks) {
      track.finalizedChunks.push(track.currentChunk);
      this.#finalizedChunks.push(track.currentChunk);
      track.currentChunk = null;
    }
    if (flushStreamingWriter) {
      this.#maybeFlushStreamingTargetWriter();
    }
  }
  #maybeFlushStreamingTargetWriter() {
    if (this.#writer instanceof StreamTargetWriter) {
      this.#writer.flush();
    }
  }
  #ensureNotFinalized() {
    if (this.#finalized) {
      throw new Error("Cannot add new video or audio chunks after the file has been finalized.");
    }
  }
  /** Finalizes the file, making it ready for use. Must be called after all video and audio chunks have been added. */
  finalize() {
    if (this.#finalized) {
      throw new Error("Cannot finalize a muxer more than once.");
    }
    if (this.#options.fastStart === "fragmented") {
      for (let videoSample of this.#videoSampleQueue) this.#addSampleToTrack(this.#videoTrack, videoSample);
      for (let audioSample of this.#audioSampleQueue) this.#addSampleToTrack(this.#audioTrack, audioSample);
      this.#finalizeFragment(false);
    } else {
      if (this.#videoTrack) this.#finalizeCurrentChunk(this.#videoTrack);
      if (this.#audioTrack) this.#finalizeCurrentChunk(this.#audioTrack);
    }
    let tracks = [this.#videoTrack, this.#audioTrack].filter(Boolean);
    if (this.#options.fastStart === "in-memory") {
      let mdatSize;
      for (let i = 0; i < 2; i++) {
        let movieBox2 = moov(tracks, this.#creationTime);
        let movieBoxSize = this.#writer.measureBox(movieBox2);
        mdatSize = this.#writer.measureBox(this.#mdat);
        let currentChunkPos = this.#writer.pos + movieBoxSize + mdatSize;
        for (let chunk of this.#finalizedChunks) {
          chunk.offset = currentChunkPos;
          for (let { data } of chunk.samples) {
            currentChunkPos += data.byteLength;
            mdatSize += data.byteLength;
          }
        }
        if (currentChunkPos < 2 ** 32) break;
        if (mdatSize >= 2 ** 32) this.#mdat.largeSize = true;
      }
      let movieBox = moov(tracks, this.#creationTime);
      this.#writer.writeBox(movieBox);
      this.#mdat.size = mdatSize;
      this.#writer.writeBox(this.#mdat);
      for (let chunk of this.#finalizedChunks) {
        for (let sample of chunk.samples) {
          this.#writer.write(sample.data);
          sample.data = null;
        }
      }
    } else if (this.#options.fastStart === "fragmented") {
      let startPos = this.#writer.pos;
      let mfraBox = mfra(tracks);
      this.#writer.writeBox(mfraBox);
      let mfraBoxSize = this.#writer.pos - startPos;
      this.#writer.seek(this.#writer.pos - 4);
      this.#writer.writeU32(mfraBoxSize);
    } else {
      let mdatPos = this.#writer.offsets.get(this.#mdat);
      let mdatSize = this.#writer.pos - mdatPos;
      this.#mdat.size = mdatSize;
      this.#mdat.largeSize = mdatSize >= 2 ** 32;
      this.#writer.patchBox(this.#mdat);
      let movieBox = moov(tracks, this.#creationTime);
      if (typeof this.#options.fastStart === "object") {
        this.#writer.seek(this.#ftypSize);
        this.#writer.writeBox(movieBox);
        let remainingBytes = mdatPos - this.#writer.pos;
        this.#writer.writeBox(free(remainingBytes));
      } else {
        this.#writer.writeBox(movieBox);
      }
    }
    this.#maybeFlushStreamingTargetWriter();
    this.#writer.finalize();
    this.#finalized = true;
  }
}
export {
  GLOBAL_TIMESCALE,
  Muxer,
  SUPPORTED_AUDIO_CODECS,
  SUPPORTED_VIDEO_CODECS
};
