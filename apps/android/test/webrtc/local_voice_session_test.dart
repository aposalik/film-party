import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/models/voice_state.dart';
import 'package:watch_together/src/webrtc/local_voice_session.dart';

void main() {
  late _UserMediaFake userMedia;
  late _FakeSender sender;
  late _MuteFake mute;
  late List<VoiceState> states;
  late int failures;
  late LocalVoiceSession session;

  setUp(() {
    userMedia = _UserMediaFake();
    sender = _FakeSender();
    mute = _MuteFake();
    states = [];
    failures = 0;
    session = LocalVoiceSession(
      getUserMedia: userMedia.call,
      setMicrophoneMute: mute.call,
      isPermissionFailure: (error) => error is _PermissionFailure,
      onState: states.add,
      onFailure: (source) {
        expect(source, WebRtcStateFailureSource.localMicrophone);
        failures += 1;
      },
    )..bindSender(sender);
  });

  tearDown(() async {
    await session.dispose();
  });

  test('construction and sender binding never request microphone', () {
    expect(userMedia.requests, isEmpty);
    expect(session.state.phase, VoicePhase.off);
  });

  test(
    'uses processing constraints and keeps only first audio track',
    () async {
      final first = _FakeTrack('audio');
      final second = _FakeTrack('audio');
      final video = _FakeTrack('video');
      userMedia.enqueueStream(_FakeStream([first, second, video]));

      await session.enable();

      expect(userMedia.requests, [
        {
          'video': false,
          'audio': {
            'echoCancellation': true,
            'noiseSuppression': true,
            'autoGainControl': true,
          },
        },
      ]);
      expect(sender.replacements, [first]);
      expect(first.stopCount, 0);
      expect(second.stopCount, 1);
      expect(video.stopCount, 1);
      expect(session.state.phase, VoicePhase.live);
    },
  );

  test(
    'mutes, unmutes, then clears sender before stopping exactly once',
    () async {
      final order = <String>[];
      final track = _FakeTrack('audio', onStop: () => order.add('stop'));
      final stream = _FakeStream([
        track,
      ], onDispose: () => order.add('dispose'));
      userMedia.enqueueStream(stream);
      sender.onReplace = (value) async {
        order.add(value == null ? 'clear' : 'attach');
      };
      await session.enable();

      await session.setMuted(true);
      await session.setMuted(false);
      await session.disable();
      await session.disable();

      expect(mute.values, [(false, track), (true, track), (false, track)]);
      expect(
        states.map((value) => value.phase),
        containsAllInOrder([
          VoicePhase.requesting,
          VoicePhase.live,
          VoicePhase.muted,
          VoicePhase.live,
          VoicePhase.off,
        ]),
      );
      expect(order, ['attach', 'clear', 'stop', 'dispose']);
      expect(track.stopCount, 1);
      expect(stream.disposeCount, 1);
    },
  );

  test('mute native failure clears sender and becomes unavailable', () async {
    final track = _FakeTrack('audio');
    userMedia.enqueueStream(_FakeStream([track]));
    await session.enable();
    mute.fail = true;

    await session.setMuted(true);

    expect(sender.replacements, [track, null]);
    expect(track.stopCount, 1);
    expect(session.state.phase, VoicePhase.unavailable);
    expect(failures, 1);
  });

  test('maps permission failure to denied without exposing error', () async {
    userMedia.enqueueError(_PermissionFailure('private device detail'));

    await session.enable();

    expect(session.state.phase, VoicePhase.denied);
    expect(failures, 1);
    expect(sender.replacements, isEmpty);
  });

  test(
    'maps no audio track and sender attach failure to unavailable',
    () async {
      final video = _FakeTrack('video');
      final noAudioStream = _FakeStream([video]);
      userMedia.enqueueStream(noAudioStream);

      await session.enable();

      expect(session.state.phase, VoicePhase.unavailable);
      expect(video.stopCount, 1);
      expect(noAudioStream.disposeCount, 1);
      expect(sender.replacements, [null]);
      expect(failures, 1);

      final audio = _FakeTrack('audio');
      final failedAttachStream = _FakeStream([audio]);
      userMedia.enqueueStream(failedAttachStream);
      sender.failNonNull = true;

      await session.enable();

      expect(session.state.phase, VoicePhase.unavailable);
      expect(sender.replacements, [null, audio, null]);
      expect(audio.stopCount, 1);
      expect(failedAttachStream.disposeCount, 1);
      expect(failures, 2);
    },
  );

  test(
    'coalesces duplicate enable while request is pending and once live',
    () async {
      final request = _Deferred<MediaStream>();
      userMedia.enqueueFuture(request.future);
      final first = session.enable();
      final second = session.enable();

      expect(userMedia.requests, hasLength(1));

      final track = _FakeTrack('audio');
      request.complete(_FakeStream([track]));
      await Future.wait([first, second]);
      await session.enable();

      expect(userMedia.requests, hasLength(1));
      expect(sender.replacements, [track]);
    },
  );

  test('disable then immediate re-enable owns fresh request', () async {
    final firstRequest = _Deferred<MediaStream>();
    final secondRequest = _Deferred<MediaStream>();
    userMedia.enqueueFuture(firstRequest.future);
    userMedia.enqueueFuture(secondRequest.future);

    final firstEnable = session.enable();
    final disabling = session.disable();
    final secondEnable = session.enable();

    expect(userMedia.requests, hasLength(2));

    final firstTrack = _FakeTrack('audio');
    firstRequest.complete(_FakeStream([firstTrack]));
    await firstEnable;
    expect(firstTrack.stopCount, 1);
    expect(
      sender.replacements.where((value) => identical(value, firstTrack)),
      isEmpty,
    );

    final secondTrack = _FakeTrack('audio');
    secondRequest.complete(_FakeStream([secondTrack]));
    await Future.wait([disabling, secondEnable]);

    expect(sender.replacements.last, same(secondTrack));
    expect(session.state.phase, VoicePhase.live);
  });

  test('each cancelled generation owns a fresh ordered sender clear', () async {
    final attachOne = _Deferred<void>();
    final clearOne = _Deferred<void>();
    final attachTwo = _Deferred<void>();
    final clearTwo = _Deferred<void>();
    final firstTrack = _FakeTrack('audio');
    final secondTrack = _FakeTrack('audio');
    userMedia.enqueueStream(_FakeStream([firstTrack]));
    userMedia.enqueueStream(_FakeStream([secondTrack]));
    var clearCount = 0;
    sender.onReplace = (value) async {
      if (identical(value, firstTrack)) await attachOne.future;
      if (identical(value, secondTrack)) await attachTwo.future;
      if (value == null) {
        clearCount += 1;
        await (clearCount == 1 ? clearOne.future : clearTwo.future);
      }
    };

    final firstEnable = session.enable();
    await _flush();
    final firstDisable = session.disable();
    final secondEnable = session.enable();
    await _flush();
    final secondDisable = session.disable();

    expect(sender.replacements, [firstTrack]);
    attachOne.complete();
    await _flush();
    expect(sender.replacements, [firstTrack, null]);
    expect(firstTrack.stopCount, 0);

    clearOne.complete();
    await _flush();
    expect(sender.replacements, [firstTrack, null, secondTrack]);
    expect(firstTrack.stopCount, 1);

    attachTwo.complete();
    await _flush();
    expect(sender.replacements, [firstTrack, null, secondTrack, null]);
    expect(secondTrack.stopCount, 0);

    clearTwo.complete();
    await Future.wait([firstEnable, firstDisable, secondEnable, secondDisable]);

    expect(firstTrack.stopCount, 1);
    expect(secondTrack.stopCount, 1);
    expect(sender.replacements.last, isNull);
    expect(session.state.phase, VoicePhase.off);
  });

  test(
    'mute then unmute preserves invocation order and latest intent',
    () async {
      final track = _FakeTrack('audio');
      userMedia.enqueueStream(_FakeStream([track]));
      await session.enable();
      final baselineCalls = mute.values.length;
      final first = _Deferred<void>();
      final second = _Deferred<void>();
      mute.onCall = (muted, _) => mute.values.length == baselineCalls + 1
          ? first.future
          : second.future;

      final muting = session.setMuted(true);
      await _flush();
      final unmuting = session.setMuted(false);
      await _flush();
      expect(mute.values.skip(baselineCalls).map((value) => value.$1), [true]);

      first.complete();
      await _flush();
      expect(mute.values.skip(baselineCalls).map((value) => value.$1), [
        true,
        false,
      ]);
      second.complete();
      await Future.wait([muting, unmuting]);

      expect(mute.physicalMuted, isFalse);
      expect(session.state.phase, VoicePhase.live);
    },
  );

  test(
    'unmute then mute preserves invocation order and latest intent',
    () async {
      final track = _FakeTrack('audio');
      userMedia.enqueueStream(_FakeStream([track]));
      await session.enable();
      await session.setMuted(true);
      final baselineCalls = mute.values.length;
      final first = _Deferred<void>();
      final second = _Deferred<void>();
      mute.onCall = (muted, _) => mute.values.length == baselineCalls + 1
          ? first.future
          : second.future;

      final unmuting = session.setMuted(false);
      await _flush();
      final muting = session.setMuted(true);
      await _flush();
      expect(mute.values.skip(baselineCalls).map((value) => value.$1), [false]);

      first.complete();
      await _flush();
      expect(mute.values.skip(baselineCalls).map((value) => value.$1), [
        false,
        true,
      ]);
      second.complete();
      await Future.wait([unmuting, muting]);

      expect(mute.physicalMuted, isTrue);
      expect(session.state.phase, VoicePhase.muted);
    },
  );

  test('disable makes a deferred mute completion harmless', () async {
    final track = _FakeTrack('audio');
    userMedia.enqueueStream(_FakeStream([track]));
    await session.enable();
    final nativeMute = _Deferred<void>();
    mute.onCall = (_, _) => nativeMute.future;

    final muting = session.setMuted(true);
    await _flush();
    var disableSettled = false;
    final disabling = session.disable().then((_) => disableSettled = true);
    await _flush();

    expect(sender.replacements.last, isNull);
    expect(track.stopCount, 0);
    expect(disableSettled, isFalse);

    nativeMute.complete();
    await Future.wait([muting, disabling]);

    expect(track.stopCount, 1);
    expect(session.state.phase, VoicePhase.off);
    expect(states.last.phase, VoicePhase.off);
  });

  test(
    'new live attach waits old global mute then explicitly unmutes',
    () async {
      final oldTrack = _FakeTrack('audio');
      final newTrack = _FakeTrack('audio');
      userMedia.enqueueStream(_FakeStream([oldTrack]));
      userMedia.enqueueStream(_FakeStream([newTrack]));
      await session.enable();
      final oldMute = _Deferred<void>();
      mute.onCall = (muted, track) => muted && identical(track, oldTrack)
          ? oldMute.future
          : Future<void>.value();

      final muting = session.setMuted(true);
      await _flush();
      final disabling = session.disable();
      final enabling = session.enable();
      await _flush();

      expect(sender.replacements, [oldTrack, null]);
      expect(sender.replacements, isNot(contains(newTrack)));
      expect(oldTrack.stopCount, 0);

      oldMute.complete();
      await Future.wait([muting, disabling, enabling]);

      expect(sender.replacements, [oldTrack, null, newTrack]);
      expect(oldTrack.stopCount, 1);
      expect(mute.values.last, (false, newTrack));
      expect(mute.physicalMuted, isFalse);
      expect(session.state.phase, VoicePhase.live);
    },
  );

  test('reset uses the global mute barrier before a fresh attach', () async {
    final oldTrack = _FakeTrack('audio');
    final newTrack = _FakeTrack('audio');
    userMedia.enqueueStream(_FakeStream([oldTrack]));
    userMedia.enqueueStream(_FakeStream([newTrack]));
    await session.enable();
    final oldMute = _Deferred<void>();
    mute.onCall = (muted, track) => muted && identical(track, oldTrack)
        ? oldMute.future
        : Future<void>.value();

    final muting = session.setMuted(true);
    await _flush();
    final resetting = session.reset();
    final enabling = session.enable();
    await _flush();

    expect(sender.replacements, [oldTrack, null]);
    expect(oldTrack.stopCount, 0);

    oldMute.complete();
    await Future.wait([muting, resetting, enabling]);

    expect(sender.replacements.last, newTrack);
    expect(oldTrack.stopCount, 1);
    expect(mute.values.last, (false, newTrack));
    expect(mute.physicalMuted, isFalse);
    expect(session.state.phase, VoicePhase.live);
  });

  test(
    'dispose waits the global mute barrier before stopping tracks',
    () async {
      final track = _FakeTrack('audio');
      userMedia.enqueueStream(_FakeStream([track]));
      await session.enable();
      final oldMute = _Deferred<void>();
      mute.onCall = (muted, _) => muted ? oldMute.future : Future<void>.value();

      final muting = session.setMuted(true);
      await _flush();
      var disposeSettled = false;
      final disposing = session.dispose().then((_) => disposeSettled = true);
      await _flush();

      expect(sender.replacements.last, isNull);
      expect(track.stopCount, 0);
      expect(disposeSettled, isFalse);

      oldMute.complete();
      await Future.wait([muting, disposing]);

      expect(track.stopCount, 1);
      expect(session.state.phase, VoicePhase.off);
    },
  );

  test(
    'late stream after reset is stopped without reset waiting for it',
    () async {
      final request = _Deferred<MediaStream>();
      userMedia.enqueueFuture(request.future);
      final enabling = session.enable();

      await session.reset().timeout(const Duration(seconds: 1));
      expect(session.state.phase, VoicePhase.off);

      final track = _FakeTrack('audio');
      final lateStream = _FakeStream([track]);
      request.complete(lateStream);
      await enabling;

      expect(track.stopCount, 1);
      expect(lateStream.disposeCount, 1);
      expect(
        sender.replacements.where((value) => identical(value, track)),
        isEmpty,
      );
      expect(session.state.phase, VoicePhase.off);
    },
  );

  test(
    'late stream after dispose is stopped and cannot publish state',
    () async {
      final request = _Deferred<MediaStream>();
      userMedia.enqueueFuture(request.future);
      final enabling = session.enable();

      await session.dispose();
      final stateCount = states.length;
      final track = _FakeTrack('audio');
      final lateStream = _FakeStream([track]);
      request.complete(lateStream);
      await enabling;

      expect(track.stopCount, 1);
      expect(lateStream.disposeCount, 1);
      expect(states, hasLength(stateCount));
      await session.enable();
      expect(userMedia.requests, hasLength(1));
    },
  );

  test('track ending during pending attach is cleared before stop', () async {
    final attachment = _Deferred<void>();
    final clear = _Deferred<void>();
    final order = <String>[];
    final track = _FakeTrack('audio', onStop: () => order.add('stop'));
    userMedia.enqueueStream(_FakeStream([track]));
    sender.onReplace = (value) async {
      if (value == track) await attachment.future;
      if (value == null) {
        order.add('clear');
        await clear.future;
      }
    };

    final enabling = session.enable();
    await _flush();
    track.end();
    attachment.complete();
    await _flush();

    expect(sender.replacements.last, isNull);
    expect(track.stopCount, 0);

    clear.complete();
    await enabling;

    expect(order, ['clear', 'stop']);
    expect(session.state.phase, VoicePhase.unavailable);
    expect(track.stopCount, 1);
  });

  test('reset wins a concurrent track-ended cleanup', () async {
    final clear = _Deferred<void>();
    final track = _FakeTrack('audio');
    userMedia.enqueueStream(_FakeStream([track]));
    sender.onReplace = (value) async {
      if (value == null) await clear.future;
    };
    await session.enable();

    track.end();
    await _flush();
    final reset = session.reset();
    clear.complete();
    await reset;
    await _flush();

    expect(session.state.phase, VoicePhase.off);
    expect(track.stopCount, 1);
  });

  test('stream dispose failure does not block safe cleanup', () async {
    final track = _FakeTrack('audio');
    final stream = _FakeStream([track], failDispose: true);
    userMedia.enqueueStream(stream);
    await session.enable();

    await session.disable();

    expect(track.stopCount, 1);
    expect(stream.disposeCount, 1);
    expect(session.state.phase, VoicePhase.off);
  });

  test('repeated microphone cycles clean each wrapper exactly once', () async {
    for (var index = 0; index < 20; index += 1) {
      final track = _FakeTrack('audio');
      final stream = _FakeStream([track]);
      userMedia.enqueueStream(stream);

      await session.enable();
      await session.disable();

      expect(track.stopCount, 1);
      expect(stream.disposeCount, 1);
    }
  });

  test('reset and dispose cleanup are idempotent', () async {
    final track = _FakeTrack('audio');
    final stream = _FakeStream([track]);
    userMedia.enqueueStream(stream);
    await session.enable();

    await Future.wait([session.reset(), session.reset()]);
    await Future.wait([session.dispose(), session.dispose()]);

    expect(sender.replacements.where((value) => value == null), hasLength(2));
    expect(track.stopCount, 1);
    expect(stream.disposeCount, 1);
    expect(session.state.phase, VoicePhase.off);
  });
}

Future<void> _flush() async {
  for (var index = 0; index < 8; index += 1) {
    await Future<void>.value();
  }
}

class _UserMediaFake {
  final requests = <Map<String, dynamic>>[];
  final _results = <Future<MediaStream>>[];

  void enqueueStream(MediaStream stream) {
    _results.add(Future.value(stream));
  }

  void enqueueFuture(Future<MediaStream> stream) {
    _results.add(stream);
  }

  void enqueueError(Object error) {
    _results.add(Future.error(error));
  }

  Future<MediaStream> call(Map<String, dynamic> constraints) {
    requests.add(constraints);
    return _results.removeAt(0);
  }
}

class _MuteFake {
  final values = <(bool, MediaStreamTrack)>[];
  Future<void> Function(bool muted, MediaStreamTrack track)? onCall;
  bool physicalMuted = false;
  bool fail = false;

  Future<void> call(bool muted, MediaStreamTrack track) async {
    values.add((muted, track));
    if (fail) throw StateError('raw mute failure');
    await onCall?.call(muted, track);
    physicalMuted = muted;
  }
}

class _FakeSender implements RTCRtpSender {
  final replacements = <MediaStreamTrack?>[];
  Future<void> Function(MediaStreamTrack? track)? onReplace;
  bool failNonNull = false;

  @override
  Future<void> replaceTrack(MediaStreamTrack? track) async {
    replacements.add(track);
    if (failNonNull && track != null) throw StateError('raw sender failure');
    await onReplace?.call(track);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeTrack implements MediaStreamTrack {
  _FakeTrack(this.kind, {this.onStop});

  @override
  final String kind;
  final void Function()? onStop;
  int stopCount = 0;
  bool _enabled = true;

  @override
  StreamTrackCallback? onEnded;

  @override
  bool get enabled => _enabled;

  @override
  set enabled(bool value) {
    _enabled = value;
  }

  @override
  Future<void> stop() async {
    stopCount += 1;
    onStop?.call();
  }

  void end() => onEnded?.call();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeStream extends MediaStream {
  _FakeStream(this.tracks, {this.onDispose, this.failDispose = false})
    : super('fake', 'local');

  final List<MediaStreamTrack> tracks;
  final void Function()? onDispose;
  final bool failDispose;
  int disposeCount = 0;

  @override
  List<MediaStreamTrack> getTracks() => List.unmodifiable(tracks);

  @override
  List<MediaStreamTrack> getAudioTracks() =>
      tracks.where((track) => track.kind == 'audio').toList();

  @override
  List<MediaStreamTrack> getVideoTracks() =>
      tracks.where((track) => track.kind == 'video').toList();

  @override
  Future<void> dispose() async {
    disposeCount += 1;
    onDispose?.call();
    if (failDispose) throw StateError('raw stream dispose failure');
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Deferred<T> {
  _Deferred() {
    future = _completer.future;
  }

  final Completer<T> _completer = Completer<T>();
  late final Future<T> future;

  void complete([T? value]) => _completer.complete(value as T);
}

class _PermissionFailure implements Exception {
  const _PermissionFailure(this.detail);

  final String detail;
}
