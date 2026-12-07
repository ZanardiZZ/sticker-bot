'use strict';

const assert = require('assert');
const { Buffer } = require('buffer');

const { proto } = require('/home/dev/work/sticker-bot2-baileys-canary/node_modules/@whiskeysockets/baileys/WAProto');
const { Writer } = require('/home/dev/work/sticker-bot2-baileys-canary/node_modules/protobufjs/minimal');
const { attachAudio, installStickerAudioPatch, decodeEmbeddedAudio } = require('/home/dev/work/sticker-bot2-baileys-canary/src/server/stickerAudioPatch');

installStickerAudioPatch(proto);

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const timer = require('timers').setTimeout;
const bridgeSource = fs.readFileSync('/home/dev/work/sticker-bot2-baileys-canary/src/server/baileysBridge.js', 'utf8');
const sendFileStart = bridgeSource.indexOf('async function sendFile(msg) {');
const sendFileEnd = bridgeSource.indexOf('\nasync function rpc(msg)', sendFileStart);
assert(sendFileStart >= 0 && sendFileEnd > sendFileStart, 'bridge sendFile function must exist');
const sendFileSource = bridgeSource.slice(sendFileStart, sendFileEnd);
const stickerBytes = Buffer.from('fixture-webp');
const fixtureAudioBytes = Buffer.from('fixture-opus');
let relayCalls = 0;
let capturedOutgoing = null;
let capturedAudioSeconds = null;
let capturedAudioBytes = null;
const fakeSock = {
  logger: {}, config: { options: {} }, user: { id: 'bot@s.whatsapp.net' },
  waUploadToServer: async (stream, options) => ({ url: `https://media.test/${options.mediaType}` }),
  relayMessage: async (chatId, message, options) => { relayCalls += 1; capturedOutgoing = { chatId, message, options }; },
  sendMessage: async () => { throw new Error('must not send sticker and audio separately'); }
};
const fakeUtils = {
  prepareWAMessageMedia: async (content) => {
    if (content.audio) { capturedAudioSeconds = content.seconds ?? null; capturedAudioBytes = Buffer.from(content.audio); }
    return content.sticker
      ? { stickerMessage: { mimetype: 'image/webp', fileSha256: Buffer.from('same-sticker-hash'), fileEncSha256: Buffer.from('enc-hash'), mediaKey: Buffer.from('media-key'), directPath: '/media/sticker' } }
      : { audioMessage: { mimetype: content.mimetype, fileSha256: Buffer.from('audio-hash'), seconds: content.seconds, mediaKey: Buffer.from('audio-key'), directPath: '/media/audio' } };
  },
  generateWAMessageFromContent: (chatId, content) => ({ key: { id: 'sound-sticker-fixture-id', remoteJid: chatId }, message: content })
};
const context = {
  Buffer, require, proto, Writer, sock: fakeSock, path, fs,
  dataBuffer: (value) => Buffer.from(value.split(',').pop(), 'base64'),
  getBaileysMessageUtils: async () => fakeUtils,
  attachAudio, messages: new Map()
};
vm.createContext(context);
vm.runInContext(`${sendFileSource}\nsendFile({ dataUrl: 'data:image/webp;base64,${stickerBytes.toString('base64')}', fileName: 'sticker.webp', mimetype: 'image/webp', asSticker: true, chatId: 'test@s.whatsapp.net', audioDataUrl: 'data:audio/ogg; codecs=opus;base64,${fixtureAudioBytes.toString('base64')}', audioMimetype: 'audio/ogg; codecs=opus', audioSeconds: 5.42 }).then(() => { globalThis.finished = true; }).catch((error) => { globalThis.failure = error.message; });`, context);
(async () => {
  for (let i = 0; i < 50 && !context.finished && !context.failure; i += 1) await new Promise((resolve) => timer(resolve, 2));
  assert.strictEqual(context.failure, undefined, context.failure);
  assert.strictEqual(relayCalls, 1, 'a sound sticker must use exactly one relay message');
  assert.strictEqual(capturedOutgoing.chatId, 'test@s.whatsapp.net');
  assert.strictEqual(capturedAudioSeconds, 5.42, 'bridge must pass known audio duration into Baileys preparation');
  assert.deepStrictEqual(capturedAudioBytes, fixtureAudioBytes, 'data URL parser must preserve the complete Opus bytes when MIME parameters are present');
  const outgoingWire = Buffer.from(proto.Message.encode(capturedOutgoing.message).finish());
  const decodedOutgoing = proto.Message.decode(outgoingWire);
  assert(decodedOutgoing.audioStickerMessage, 'outgoing Message must use audioStickerMessage field 134');
  assert(decodedOutgoing.audioStickerMessage.message?.stickerMessage, 'wrapper must contain StickerMessage at field 26');
  const nestedSticker = decodedOutgoing.audioStickerMessage.message.stickerMessage;
  const nestedWire = Buffer.from(proto.Message.StickerMessage.encode(nestedSticker).finish());
  const nestedAudioBytes = decodeEmbeddedAudio(nestedWire);
  assert(nestedAudioBytes, 'outgoing sticker must embed AudioMessage');
  const nestedAudio = proto.Message.AudioMessage.decode(nestedAudioBytes);
  assert.strictEqual(nestedAudio.seconds, 5, "protobuf AudioMessage.seconds is integer seconds");
  assert.strictEqual(nestedAudio.mimetype, 'audio/ogg; codecs=opus');
  assert(nestedSticker.contextInfo, 'sticker pairing context must be present');
  assert(nestedAudio.contextInfo, 'audio pairing context must be present');
  assert(nestedSticker.contextInfo, 'sticker contextInfo must decode');
  assert(nestedAudio.contextInfo, 'audio contextInfo must decode');
  require('fs').writeSync(1, 'PASS field-134 audio-sticker envelope, paired hashes, Opus MIME, and duration\n');
})()