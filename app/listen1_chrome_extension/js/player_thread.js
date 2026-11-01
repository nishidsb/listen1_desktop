/* eslint-disable no-underscore-dangle */
/* global MediaMetadata playerSendMessage MediaService */
/* global Howl Howler */
{
  /**
   * Player class containing the state of our playlist and where we are in it.
   * Includes all methods for playing, skipping, updating the display, etc.
   * @param {Array} playlist Array of objects with playlist song details ({title, file, howl}).
   */
  class Player {
    constructor() {
      this.playlist = [];
      this._random_playlist = [];
      this.index = -1;
      this._loop_mode = 0;
      this._media_uri_list = {};
      this.playedFrom = 0;
      this.mode = 'background';
      this.skipTime = 15;
      // ---- stall / failure recovery state -------------------------------
      // howler queues play() forever on an unloaded Howl, so a single stale
      // reference used to freeze auto-advance for the rest of the session.
      this._wantsPlay = false;
      this._silentSince = 0;
      this._lastProgressAt = 0;
      this._lastPos = 0;
      this._stallRetries = 0;
      this._autoSkippedFor = null;
      this._prefetching = {};
      this._prefetched = {};
    }

    setMode(newMode) {
      this.mode = newMode;
    }

    setRefreshRate(rate = 10) {
      clearInterval(this.refreshTimer);
      // keep ticking while a play intent exists: a stalled stream reports
      // playing() === false, so gating on playing() would hide it forever
      this.refreshTimer = setInterval(() => {
        if (this.playing || this._wantsPlay) this.sendFrameUpdate(true);
      }, 1000 / rate);
    }

    get currentAudio() {
      return this.playlist[this.index];
    }

    get currentHowl() {
      return this.currentAudio && this.currentAudio.howl;
    }

    get playing() {
      return this.currentHowl ? this.currentHowl.playing() : false;
    }

    // eslint-disable-next-line class-methods-use-this
    get muted() {
      return !!Howler._muted;
    }

    // ------------------------------------------------------------------ howl
    // A Howl that went through Howler.unload() (or our own unload) can never
    // play again: howler pushes the play() call into _queue and waits for a
    // 'load' that will never come. Drop such references instead of reusing.
    howlUsable(track) {
      const h = track && track.howl;
      if (!h) return false;
      try {
        return h.state() === 'loaded';
      } catch (e) {
        return false;
      }
    }

    disposeHowl(track) {
      if (!track) return;
      const h = track.howl;
      track.howl = null;
      if (h) {
        try {
          h.off();
          h.unload();
        } catch (e) {
          // already disposed
        }
      }
    }

    mediaUrlFor(track) {
      if (!track) return null;
      return (
        this._media_uri_list[track.id] ||
        this._prefetched[track.id] ||
        this._media_uri_list[track.url] ||
        null
      );
    }

    insertAudio(audio, idx) {
      if (this.playlist.find((i) => audio.id === i.id)) return;

      const audioData = {
        ...audio,
        disabled: false, // avoid first time load block
        howl: null,
      };
      if (typeof idx === 'number' && idx >= 0) {
        this.playlist.splice(idx, 0, audioData);
      } else {
        this.playlist.push(audioData);
      }
      this.sendPlaylistEvent();
      this.sendLoadEvent();
    }

    static array_move(arr, old_index, new_index) {
      // https://stackoverflow.com/questions/5306680/move-an-array-element-from-one-array-position-to-another
      if (new_index >= arr.length) {
        let k = new_index - arr.length + 1;
        while (k > 0) {
          k -= 1;
          arr.push(undefined);
        }
      }
      arr.splice(new_index, 0, arr.splice(old_index, 1)[0]);
      return arr; // for testing
    }

    insertAudioByDirection(audio, to_audio, direction) {
      const originTrack = this.playlist[this.index];
      const index = this.playlist.findIndex((i) => i.id === audio.id);
      let insertIndex = this.playlist.findIndex((i) => i.id === to_audio.id);
      if (index === insertIndex) {
        return;
      }
      if (insertIndex > index) {
        insertIndex -= 1;
      }
      const offset = direction === 'top' ? 0 : 1;
      this.playlist = Player.array_move(
        this.playlist,
        index,
        insertIndex + offset
      );
      const foundOriginTrackIndex = this.playlist.findIndex(
        (i) => i.id === originTrack.id
      );
      if (foundOriginTrackIndex >= 0) {
        this.index = foundOriginTrackIndex;
      }

      this.sendPlaylistEvent();
      this.sendLoadEvent();
    }

    removeAudio(idx) {
      if (!this.playlist[idx]) {
        return;
      }
      // restore playing status before change
      const isPlaying = this.playing;
      const { id: trackId } = this.currentAudio;

      if (isPlaying && this.playlist[idx].id === trackId) {
        this.pause();
      }

      this.disposeHowl(this.playlist[idx]);
      this.playlist.splice(idx, 1);
      const newIndex = this.playlist.findIndex((i) => i.id === trackId);
      if (newIndex >= 0) {
        this.index = newIndex;
      } else {
        // current playing is deleted
        if (idx >= this.playlist.length) {
          this.index = this.playlist.length - 1;
        } else {
          this.index = idx;
        }
        if (isPlaying) {
          this.play();
        }
      }

      this.sendPlaylistEvent();
      this.sendLoadEvent();
    }

    appendAudioList(list) {
      if (!Array.isArray(list)) {
        return;
      }
      list.forEach((audio) => {
        this.insertAudio(audio);
      });
    }

    clearPlaylist() {
      this.stopAll(); // stop the loadded track before remove list
      this.playlist = [];
      this._media_uri_list = {};
      this._prefetched = {};
      this._wantsPlay = false;
      Howler.unload();
      this.sendPlaylistEvent();
      this.sendLoadEvent();
    }

    stopAll() {
      this.playlist.forEach((i) => {
        this.disposeHowl(i);
      });
    }

    setNewPlaylist(list) {
      if (list.length) {
        // stop current
        this.stopAll();
        Howler.unload();
        this._media_uri_list = {};
        this._prefetched = {};

        this.playlist = list.map((audio) => ({
          ...audio,
          howl: null,
        }));
        // TODO: random mode need random choose first song to load
        this.index = 0;
        this.load(0);
      }
      this.sendPlaylistEvent();
    }

    playById(id) {
      const idx = this.playlist.findIndex((audio) => audio.id === id);
      if (idx < 0) return;
      // a manual pick always gets another chance, even if it failed before
      this.playlist[idx].disabled = false;
      this.play(idx);
    }

    loadById(id) {
      const idx = this.playlist.findIndex((audio) => audio.id === id);
      this.load(idx);
    }

    /**
     * Play a song in the playlist.
     * @param  {Number} index Index of the song in the playlist
     * (leave empty to play the first or current).
     */
    play(idx) {
      this.load(idx);

      const data = this.playlist[this.index];
      if (!data) return;
      data.disabled = false;
      this._wantsPlay = true;
      this._silentSince = Date.now();
      this._lastProgressAt = Date.now();
      if (!this.howlUsable(data) || !this.mediaUrlFor(data)) {
        // no usable url yet (or the cached one is stale) → resolve again
        this.retrieveMediaUrl(this.index, true);
      } else {
        this.finishLoad(this.index, true);
      }
    }

    retrieveMediaUrl(index, playNow) {
      const target = this.playlist[index];
      if (!target) return;
      const trackId = target.id;
      const msg = {
        type: 'BG_PLAYER:RETRIEVE_URL',
        data: {
          ...target,
          howl: undefined,
          index,
          playNow,
        },
      };

      const onFail = () => {
        msg.type = 'BG_PLAYER:RETRIEVE_URL_FAIL';
        const at = this.playlist.findIndex((i) => i.id === trackId);
        this.setAudioDisabled(true, at);
        playerSendMessage(this.mode, msg);
        // never leave the player sitting on a dead track
        if (playNow) this.skip('next');
      };

      try {
        MediaService.bootstrapTrack(
          msg.data,
          (bootinfo) => {
            msg.type = 'BG_PLAYER:RETRIEVE_URL_SUCCESS';
            msg.data = { ...msg.data, ...bootinfo };

            const at = this.playlist.findIndex((i) => i.id === trackId);
            if (at < 0) return; // playlist changed while resolving
            this.playlist[at].bitrate = bootinfo.bitrate;
            this.playlist[at].platform = bootinfo.platform;

            if (!bootinfo || !bootinfo.url) {
              onFail();
              return;
            }
            this.setMediaURI(bootinfo.url, trackId);
            this.setAudioDisabled(false, at);
            this.finishLoad(at, playNow);
            playerSendMessage(this.mode, msg);
          },
          onFail
        );
      } catch (e) {
        onFail();
      }
    }

    /**
     * Load a song from the playlist.
     * @param  {Number} index Index of the song in the playlist
     * (leave empty to load the first or current).
     */
    load(idx) {
      let index = typeof idx === 'number' ? idx : this.index;
      if (index < 0) return;
      if (!this.playlist[index]) {
        index = 0;
      }
      const target = this.playlist[index];
      if (!target) return;
      // stop when load new track to avoid multiple songs play in same time.
      // Only the previous track's Howl is disposed — calling Howler.unload()
      // here destroyed every Howl while the playlist kept the references,
      // which is what froze playback on revisited tracks.
      if (index !== this.index) {
        const prev = this.playlist[this.index];
        if (prev && prev !== target) this.disposeHowl(prev);
        this._stallRetries = 0;
        this._autoSkippedFor = null;
      }
      this.index = index;

      this.sendLoadEvent();
    }

    finishLoad(index, playNow) {
      const data = this.playlist[index];
      if (!data) return;

      // If we already loaded this track, use the current one.
      // Otherwise, setup and load a new Howl.
      const self = this;
      if (!this.howlUsable(data)) {
        this.disposeHowl(data);
        const src = this.mediaUrlFor(data);
        if (!src) return;

        data.howl = new Howl({
          src: [src],
          format: 'mp3', // bypass Howl checking url extension, issue #1200
          volume: 1,
          mute: self.muted,
          html5: true, // Force to HTML5 so that the audio can stream in (best for large files).
          onplay() {
            self._stallRetries = 0;
            self._autoSkippedFor = null;
            self._lastProgressAt = Date.now();
            self._silentSince = 0;
            if ('mediaSession' in navigator) {
              const { mediaSession } = navigator;
              mediaSession.playbackState = 'playing';
              if (self.currentAudio) {
                mediaSession.metadata = new MediaMetadata({
                  title: self.currentAudio.title,
                  artist: self.currentAudio.artist,
                  album: `Listen 1  •  ${(
                    self.currentAudio.album || '<???>'
                  ).padEnd(100)}`,
                  artwork: [
                    {
                      src: self.currentAudio.img_url,
                      sizes: '500x500',
                    },
                  ],
                });
              }
            }
            self.currentAudio.disabled = false;
            // Date.now() returns a millisecond timestamp that needs to be converted to a second timestamp
            self.playedFrom = Math.round(Date.now() / 1000);
            self.sendPlayingEvent('Playing');
            self.prefetchNext();
          },
          onload() {
            if (self.currentAudio) self.currentAudio.disabled = false;
            self.sendPlayingEvent('Loaded');
          },
          onend() {
            switch (self.loop_mode) {
              case 2:
                self.skip('random');
                break;

              case 1:
                self.play();
                break;

              case 0:
              default:
                self.skip('next');
                break;
            }
            self.sendPlayingEvent('Ended');
          },
          onpause() {
            if (navigator.mediaSession) {
              navigator.mediaSession.playbackState = 'paused';
            }
            self.sendPlayingEvent('Paused');
          },
          onstop() {
            self.sendPlayingEvent('Stopped');
          },
          onseek() {},
          onvolume() {},
          onloaderror(id, err) {
            self.handlePlaybackError(data, err || 'load error');
          },
          onplayerror(id, err) {
            self.handlePlaybackError(data, err || 'play error');
          },
        });
      }

      if (playNow) {
        if (this.playing && index === this.index) {
          return;
        }
        this.playlist.forEach((i) => {
          if (i.howl && i.howl !== this.currentHowl) {
            i.howl.stop();
          }
        });
        try {
          this.currentHowl.play();
        } catch (e) {
          this.handlePlaybackError(data, 'play threw');
        }
      }
    }

    // A failing url (expired CDN token, 403, html5 decode error) used to only
    // disable the track and leave the player silently parked on it. Now it
    // re-resolves the same song on another platform once, then advances —
    // which is what users expect from "连播".
    handlePlaybackError(track, reason) {
      if (!track) return;
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:PLAY_FAILED',
        data: reason,
      });
      this.disposeHowl(track);
      delete this._media_uri_list[track.id];
      delete this._prefetched[track.id];
      this.sendPlayingEvent('err');

      // one cross-platform retry per track, then give up and skip
      if (
        !track.triedAlternative &&
        typeof MediaService.bootstrapTrackAlternative === 'function' &&
        typeof isElectron !== 'undefined' &&
        isElectron()
      ) {
        track.triedAlternative = true;
        const trackId = track.id;
        try {
          MediaService.bootstrapTrackAlternative(
            track,
            (bootinfo) => {
              const at = this.playlist.findIndex((i) => i.id === trackId);
              if (at < 0 || at !== this.index || !bootinfo || !bootinfo.url) {
                this.scheduleAutoSkip(trackId);
                return;
              }
              const target = this.playlist[at];
              target.disabled = false;
              target.platform = bootinfo.platform || target.platform;
              target.bitrate = bootinfo.bitrate || target.bitrate;
              this.setMediaURI(bootinfo.url, trackId);
              playerSendMessage(this.mode, {
                type: 'BG_PLAYER:RETRIEVE_URL_SUCCESS',
                data: { ...target, howl: undefined, url: bootinfo.url, index: at },
              });
              this.finishLoad(at, true);
            },
            () => this.scheduleAutoSkip(trackId)
          );
        } catch (e) {
          this.scheduleAutoSkip(track.id);
        }
        return;
      }
      track.disabled = true;
      this.scheduleAutoSkip(track.id);
    }

    scheduleAutoSkip(trackId) {
      if (this._autoSkippedFor === trackId) return;
      this._autoSkippedFor = trackId;
      setTimeout(() => {
        const cur = this.currentAudio;
        // only advance when the failure still belongs to the current track
        if (cur && (cur.id === trackId || !cur.howl)) {
          this.skip('next');
        }
      }, 400);
    }

    /**
     * Pause the currently playing track.
     */
    pause() {
      this._wantsPlay = false;
      if (!this.currentHowl) return;

      // Puase the sound.
      this.currentHowl.pause();
    }

    /**
     * Skip to the next or previous track.
     * @param  {String} direction 'next' or 'prev'.
     */
    skip(direction) {
      if (!this.playlist.length) return;
      // Get the next track based on the direction of the track.
      const nextIndexFn = (idx) => {
        const l = this.playlist.length;
        const random_mode = this._loop_mode === 2 || direction === 'random';

        let rdx = idx;

        if (random_mode) {
          if (this._random_playlist.length / 2 !== l) {
            // construction random playlist
            const a = Array.from({ length: l }, (_v, i) => i);
            for (let i = 0; i < l; i += 1) {
              const e = l - i - 1;
              const s = Math.floor(Math.random() * e);
              const t = a[s];
              a[s] = a[e];
              a[e] = t;
              // lookup table
              a[t + l] = e;
            }
            this._random_playlist = a;
          }
          rdx = this._random_playlist[idx + l] || idx;
        } else if (this._random_playlist.length !== 0) {
          // clear random playlist
          this._random_playlist = [];
        }

        if (direction === 'prev') {
          if (rdx === 0) rdx = l;
          rdx -= 1;
        } else {
          rdx += 1;
        }
        const result = random_mode ? this._random_playlist[rdx % l] : rdx % l;

        return result;
      };
      this.index = nextIndexFn(this.index);

      let tryCount = 0;
      while (tryCount < this.playlist.length) {
        const cand = this.playlist[this.index];
        if (cand && !cand.disabled) {
          this.play(this.index);
          return;
        }
        this.index = nextIndexFn(this.index);
        tryCount += 1;
      }
      // every track failed → tell the UI, then clear the flags so a manual
      // "next" later on can retry instead of being a dead button
      this._wantsPlay = false;
      this.playlist.forEach((i) => {
        i.disabled = false; // eslint-disable-line no-param-reassign
      });
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:RETRIEVE_URL_FAIL_ALL',
      });
      this.sendLoadEvent();
    }

    // ---------------------------------------------------------- stall guards
    // Resolve the next track's url ahead of time so the transition does not
    // spend 1-2s on a network round trip.
    prefetchNext() {
      if (!this.playlist || this.playlist.length < 2) return;
      const nextIdx = (this.index + 1) % this.playlist.length;
      const t = this.playlist[nextIdx];
      if (!t || t.disabled || this._prefetching[t.id] || this.mediaUrlFor(t)) {
        return;
      }
      this._prefetching[t.id] = true;
      try {
        MediaService.bootstrapTrack(
          { ...t, howl: undefined, index: nextIdx, playNow: false },
          (bootinfo) => {
            this._prefetching[t.id] = false;
            if (bootinfo && bootinfo.url) {
              this._prefetched[t.id] = bootinfo.url;
              // the playlist may have shifted while we were waiting
              const at = this.playlist.findIndex((i) => i.id === t.id);
              if (at >= 0) {
                this.playlist[at].bitrate = bootinfo.bitrate;
                this.playlist[at].platform = bootinfo.platform;
              }
            }
          },
          () => {
            this._prefetching[t.id] = false;
          }
        );
      } catch (e) {
        this._prefetching[t.id] = false;
      }
    }

    // Reload once, then give up and advance. Called by the frame watchdog.
    recoverStall() {
      const track = this.currentAudio;
      if (!track) return;
      this._stallRetries += 1;
      const keepPos = this.currentHowl ? this.currentHowl.seek() || 0 : 0;
      this.disposeHowl(track);
      delete this._media_uri_list[track.id];
      delete this._prefetched[track.id];
      if (this._stallRetries > 2) {
        this._stallRetries = 0;
        track.disabled = true;
        this.skip('next');
        return;
      }
      this.play(this.index);
      if (keepPos > 1) {
        setTimeout(() => {
          try {
            if (this.howlUsable(this.currentAudio)) this.currentHowl.seek(keepPos);
          } catch (e) {
            // ignore
          }
        }, 1200);
      }
    }

    checkPlaybackHealth() {
      if (!this._wantsPlay) {
        this._silentSince = 0;
        return;
      }
      const now = Date.now();
      if (!this.playing) {
        if (!this._silentSince) this._silentSince = now;
        // 8s of "should be playing but nothing is" → the howl is dead
        else if (now - this._silentSince > 8000) {
          this._silentSince = now;
          this.recoverStall();
        }
        return;
      }
      this._silentSince = 0;
      const pos = this.currentHowl ? this.currentHowl.seek() || 0 : 0;
      if (Math.abs(pos - this._lastPos) > 0.05) {
        this._lastPos = pos;
        this._lastProgressAt = now;
        return;
      }
      // 15s without a single millisecond of progress while playing
      if (now - this._lastProgressAt > 15000) {
        this._lastProgressAt = now;
        this.recoverStall();
      }
    }

    set loop_mode(input) {
      const LOOP_MODE = {
        all: 0,
        one: 1,
        shuffle: 2,
      };
      let myMode = 0;
      if (typeof input === 'string') {
        myMode = LOOP_MODE[input];
      } else {
        myMode = input;
      }
      if (!Object.values(LOOP_MODE).includes(myMode)) {
        return;
      }
      this._loop_mode = myMode;
    }

    get loop_mode() {
      return this._loop_mode;
    }

    /**
     * Set the volume and update the volume slider display.
     * @param  {Number} val Volume between 0 and 1.
     */
    set volume(val) {
      // Update the global volume (affecting all Howls).
      if (typeof val === 'number') {
        Howler.volume(val);
        this.sendVolumeEvent();
        this.sendFrameUpdate();
      }
    }

    // eslint-disable-next-line class-methods-use-this
    get volume() {
      return Howler.volume();
    }

    adjustVolume(inc) {
      this.volume = inc
        ? Math.min(this.volume + 0.1, 1)
        : Math.max(this.volume - 0.1, 0);
      this.sendVolumeEvent();
      this.sendFrameUpdate();
    }

    mute() {
      Howler.mute(true);
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:MUTE',
        data: true,
      });
    }

    unmute() {
      Howler.mute(false);
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:MUTE',
        data: false,
      });
    }

    /**
     * Seek to a new position in the currently playing track.
     * @param  {Number} per Percentage through the song to skip.
     */
    seek(per) {
      if (!this.currentHowl) return;

      // Get the Howl we want to manipulate.
      const audio = this.currentHowl;

      // Convert the percent into a seek position.
      // if (audio.playing()) {
      // }
      audio.seek(audio.duration() * per);
    }
    /**
     * Seek to a new position in the currently playing track.
     * @param {Number} seconds Seconds through the song to skip.
     */

    seekTime(seconds) {
      if (!this.currentHowl) return;
      const audio = this.currentHowl;
      audio.seek(seconds);
    }

    /**
     * Format the time from seconds to M:SS.
     * @param  {Number} secs Seconds to format.
     * @return {String}      Formatted time.
     */
    static formatTime(secs) {
      const minutes = Math.floor(secs / 60) || 0;
      const seconds = secs - minutes * 60 || 0;

      return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
    }

    setMediaURI(uri, url) {
      if (url) {
        this._media_uri_list[url] = uri;
      }
    }

    setAudioDisabled(disabled, idx) {
      if (this.playlist[idx]) {
        this.playlist[idx].disabled = disabled;
      }
    }

    async sendFrameUpdate(checkHealth = false) {
      if (checkHealth) {
        try {
          this.checkPlaybackHealth();
        } catch (e) {
          // a watchdog must never break the frame loop
        }
      }
      const data = {
        id: this.currentAudio ? this.currentAudio.id : 0,
        duration: this.currentHowl ? this.currentHowl.duration() : 0,
        pos: this.currentHowl ? this.currentHowl.seek() : 0,
        playedFrom: this.playedFrom,
        playing: this.playing,
      };
      if ('setPositionState' in navigator.mediaSession) {
        try {
          navigator.mediaSession.setPositionState({
            duration: this.currentHowl ? this.currentHowl.duration() : 0,
            playbackRate: this.currentHowl ? this.currentHowl.rate() : 1,
            position: this.currentHowl ? this.currentHowl.seek() : 0,
          });
        } catch (e) {
          // ignoring an invalid position state keeps the tick alive
        }
      }

      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:FRAME_UPDATE',
        data,
      });
    }

    async sendPlayingEvent(reason = 'UNKNOWN') {
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:PLAY_STATE',
        data: {
          isPlaying: this.playing,
          reason,
        },
      });
    }

    async sendLoadEvent() {
      const current = this.currentAudio || {};
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:LOAD',
        data: {
          currentPlaying: {
            ...current,
            howl: undefined,
          },
          playlist: {
            index: this.index,
            length: this.playlist.length,
          },
        },
      });
    }

    async sendVolumeEvent() {
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:VOLUME',
        data: this.volume * 100,
      });
    }

    async sendPlaylistEvent() {
      playerSendMessage(this.mode, {
        type: 'BG_PLAYER:PLAYLIST',
        data: this.playlist.map((audio) => ({ ...audio, howl: undefined })),
      });
    }
  }

  // Setup our new audio player class and pass it the playlist.

  const threadPlayer = new Player();
  threadPlayer.setRefreshRate();
  window.threadPlayer = threadPlayer;

  if ('mediaSession' in navigator) {
    const { mediaSession } = navigator;
    mediaSession.setActionHandler('play', () => {
      threadPlayer.play();
    });
    mediaSession.setActionHandler('pause', () => {
      threadPlayer.pause();
    });
    mediaSession.setActionHandler('seekforward', (details) => {
      // User clicked "Seek Forward" media notification icon.
      const { currentHowl } = threadPlayer;
      if (!currentHowl) return;
      const skipTime = details.seekOffset || threadPlayer.skipTime;
      const newTime = Math.min(
        currentHowl.seek() + skipTime,
        currentHowl.duration()
      );
      threadPlayer.seekTime(newTime);
      threadPlayer.sendFrameUpdate();
    });
    mediaSession.setActionHandler('seekbackward', (details) => {
      // User clicked "Seek Backward" media notification icon.
      const { currentHowl } = threadPlayer;
      if (!currentHowl) return;
      const skipTime = details.seekOffset || threadPlayer.skipTime;
      const newTime = Math.max(currentHowl.seek() - skipTime, 0);
      threadPlayer.seekTime(newTime);
      threadPlayer.sendFrameUpdate();
    });
    mediaSession.setActionHandler('seekto', (details) => {
      const { seekTime } = details;
      threadPlayer.seekTime(seekTime);
      threadPlayer.sendFrameUpdate();
    });
    mediaSession.setActionHandler('nexttrack', () => {
      threadPlayer.skip('next');
      threadPlayer.sendFrameUpdate();
    });
    mediaSession.setActionHandler('previoustrack', () => {
      threadPlayer.skip('prev');
      threadPlayer.sendFrameUpdate();
    });
  }
  playerSendMessage(this.mode, {
    type: 'BG_PLAYER:READY',
  });
}
