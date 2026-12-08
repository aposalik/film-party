// chrome.scripting.executeScript loads this file as a classic script, so it
// must stay dependency-free and must not emit ESM import/export syntax.
type ContentPlaybackCommand = {
  type: 'PLAYBACK_COMMAND';
  command: {
    action: 'play' | 'pause' | 'seek';
    targetPositionMs: number;
  };
};
type ContentPlaybackObservation = {
  status: 'playing' | 'paused' | 'seeking' | 'ended';
  positionMs: number;
  durationMs: number | null;
  sourceKind: 'chrome-tab';
};
type ContentPlaybackStateMessage = {
  type: 'PLAYBACK_STATE_FROM_CONTENT';
  state: ContentPlaybackObservation;
};
type ContentPlayerAvailabilityMessage = {
  type: 'PLAYER_AVAILABILITY';
  available: boolean;
};

const ATTACHED_FLAG = 'watchTogetherPlayerAdapter';

if (document.documentElement.dataset[ATTACHED_FLAG] !== 'attached') {
  document.documentElement.dataset[ATTACHED_FLAG] = 'attached';
  installPlayerAdapter();
}

function installPlayerAdapter(): void {
  let video: HTMLVideoElement | null = null;
  let stateInterval: number | null = null;
  let unavailableTimer: number | null = window.setTimeout(() => {
    unavailableTimer = null;
    notifyAvailability(false);
  }, 5_000);

  const reportState = (): void => {
    if (!video) return;
    const state: ContentPlaybackObservation = {
      status: video.ended
        ? 'ended'
        : video.seeking
          ? 'seeking'
          : video.paused
            ? 'paused'
            : 'playing',
      positionMs: Math.max(0, Math.floor(video.currentTime * 1_000)),
      durationMs:
        Number.isFinite(video.duration) && video.duration > 0
          ? Math.floor(video.duration * 1_000)
          : null,
      sourceKind: 'chrome-tab',
    };
    chrome.runtime.sendMessage({ type: 'PLAYBACK_STATE_FROM_CONTENT', state } satisfies ContentPlaybackStateMessage).catch(
      () => undefined,
    );
  };

  const attachVideo = (candidate: HTMLVideoElement): void => {
    if (video === candidate) return;
    video = candidate;
    if (unavailableTimer !== null) window.clearTimeout(unavailableTimer);
    unavailableTimer = null;
    notifyAvailability(true);
    for (const event of [
      'play',
      'pause',
      'seeking',
      'seeked',
      'ended',
      'durationchange',
      'loadedmetadata',
    ]) {
      candidate.addEventListener(event, reportState);
    }
    if (stateInterval !== null) window.clearInterval(stateInterval);
    stateInterval = window.setInterval(reportState, 1_000);
    reportState();
  };

  const scan = (): void => {
    const candidate = findPrimaryVideo();
    if (candidate) attachVideo(candidate);
  };

  scan();
  const observer = new MutationObserver(scan);
  observer.observe(document.documentElement, { childList: true, subtree: true });

  chrome.runtime.onMessage.addListener((message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const typed = message as ContentPlaybackCommand;
    if (typed.type !== 'PLAYBACK_COMMAND') return;
    scan();
    if (!video) {
      notifyAvailability(false);
      return;
    }
    switch (typed.command.action) {
      case 'play':
        void video.play().catch(() => undefined);
        break;
      case 'pause':
        video.pause();
        break;
      case 'seek':
        video.currentTime = typed.command.targetPositionMs / 1_000;
        break;
    }
  });
}

function findPrimaryVideo(): HTMLVideoElement | null {
  const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(
    (video) => video.isConnected && video.getClientRects().length > 0,
  );
  return videos.reduce<HTMLVideoElement | null>((best, current) => {
    if (!best) return current;
    const bestRect = best.getBoundingClientRect();
    const currentRect = current.getBoundingClientRect();
    return currentRect.width * currentRect.height > bestRect.width * bestRect.height
      ? current
      : best;
  }, null);
}

function notifyAvailability(available: boolean): void {
  chrome.runtime.sendMessage({ type: 'PLAYER_AVAILABILITY', available } satisfies ContentPlayerAvailabilityMessage).catch(
    () => undefined,
  );
}
