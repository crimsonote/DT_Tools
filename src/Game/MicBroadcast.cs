// 作用：广播麦克风音频；不负责功能开关、配置与补丁挂载。
using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using Dissonance;
using Dissonance.Audio.Capture;
using Dissonance.Audio.Codecs.Opus;
using Dissonance.Config;
using DT_Tools.Core;
using HarmonyLib;
using NAudio.Wave;
using UnityEngine;
using UnityEngine.Networking;

namespace DT_Tools.Game
{
    public static class MicBroadcast
    {
        private const string Tag = "MicBroadcast";

        private static readonly FieldInfo CaptureField =
            AccessTools.Field(typeof(DissonanceComms), "_capture");
        private static FieldInfo _microphoneField;

        private static AudioSource _source;
        private static Coroutine _loadCo;
        private static Coroutine _stopCo;
        private static long _loadGeneration;
        private static bool _loading;
        private static float _pendingVolume = 1f;
        private static float _pendingMaxSeconds = -1f;
        private static bool _localPlayback = true;

        private static AudioClip _clip;
        private static bool _micWanted;
        private static bool _micOptional;
        private static float[] _pendingMono;
        private static float _pendingStart;
        private static bool _localMuted;
        public static Action TrackFinished;

        private static MusicMicCapture _wrapper;

        // 代采模式（虚拟麦克风）：不依赖 Unity 麦克风。真实麦克风打不开时，直接把音乐 PCM
        // 填成麦克风帧推给 Dissonance 的预处理/编码管线——管线仍走原版发送链，游戏侧无感。
        // 与混入模式二选一：混入=真实帧上叠加音乐（保留说话）；代采=音乐顶替麦克风。
        private static VirtualMicCapture _virtualMic;
        private static IMicrophoneCapture _virtualReal;   // 挂载前的原采集器（可能为 null），卸载还原用
        private static bool _virtualMode;                 // 本次会话是否代采（由 PlayTrack 的 send 决定）
        /// <summary>发送方式：mix=混入真实麦克风，virtual=虚拟麦克风代采。持久化在 Mp3Playlist。</summary>
        public const string SendMix = "mix";
        /// <summary>发送方式：虚拟麦克风代采（不依赖真实麦克风，纯音乐）。</summary>
        public const string SendVirtual = "virtual";

        // 混音状态（包装器每帧读取；head 顺序推进跟随麦克风采集时钟，见 AudioMix.MixInto）
        internal static float[] MixSamples;
        internal static int MixSampleRate;
        internal static int MixHead;
        internal static float MixVolume;
        internal static bool MixActive;
        internal static int MixOutputRate;
        private static int _pendingRate;
        private static AudioMix.ResampleJob _mixJob;
        private static long _mixToken;
        private static bool _rateMismatchLogged;

        private static NoiseSuppressionLevels _savedDenoise;
        private static AecSuppressionLevels _savedAec;
        private static bool _savedRnnoise;
        private static float _savedCaptureGain;
        private static int _savedOpusBps;
        private static bool _profileTouched;

        private const int BroadcastOpusBps = 96000;

        private const int OpusAppVoip = 2048;
        private const int OpusAppAudio = 2049;
        private const int OpusCtlSetApplication = 4000;
        private const int OpusCtlGetApplication = 4001;

        [DllImport("opus", CallingConvention = CallingConvention.Cdecl)]
        private static extern int dissonance_opus_encoder_ctl_in(IntPtr st, int request, int value);

        [DllImport("opus", CallingConvention = CallingConvention.Cdecl)]
        private static extern int dissonance_opus_encoder_ctl_out(IntPtr st, int request, out int value);

        private static bool _opusAudioWanted;
        private static bool _handleProbeBroken;
        private static IntPtr _lastOpusHandle;
        private static bool _opusAudioApplied;
        private static FieldInfo _encPipelineField, _lockedEncField, _nativeEncField;

        public static bool Playing => _wrapper != null || _loading;

        public static bool Play(string rawSource, AudioPlaybackSource kind, float volume, float maxSeconds)
        {
            string uri = AudioMix.ResolveSource(rawSource, kind, Tag);
            if (string.IsNullOrEmpty(uri))
                return false;
            PlayResolved(uri, volume, maxSeconds, localPlayback: true);
            return true;
        }

        /// <summary>
        /// 随身MP3 播放入口：完整播放（自然播完触发 <see cref="TrackFinished"/>），
        /// micMix=false 时不挂包装器、不应用广播档案（纯本地播放，语音未连接也可用），
        /// 混入随后可经 <see cref="SetMicMix"/> 随时开启。
        /// </summary>
        /// <remarks>
        /// startSeconds=起始偏移（恢复暂停
        /// 书签时从原进度重建）。取代语义与 Play 一致。
        /// </remarks>
        /// <param name="rawSource">原始来源文字。</param>
        /// <param name="volume">音量，范围 0 到 1。</param>
        /// <param name="micMix">是否向全房发送；为 false 时只在本地播放。</param>
        /// <param name="startSeconds">起播位置，单位秒，默认从头开始。</param>
        /// <param name="userAgent">请求头 User-Agent；null 时使用引擎默认值（mic_music 等旧路径传 null，行为不变）。</param>
        /// <param name="send">发送方式：mix=混入真实麦克风，virtual=虚拟麦克风代采；默认 mix。</param>
        /// <returns>开始播放时为 true。</returns>
        /// <remarks>
        /// micMix=true 时：send=mix 需要真实麦克风在录音（拿不到则降级纯本地）；
        /// send=virtual 不依赖真实麦克风，直接把音乐填成麦克风帧（设备打不开也能播给全房）。
        /// 二者都不取消曲目，本地出声与语音系统解耦。
        /// </remarks>
        public static bool PlayTrack(string rawSource, float volume, bool micMix, float startSeconds = 0f, string userAgent = null, string send = SendMix)
        {
            string uri = AudioMix.ResolveSource(rawSource, AudioPlaybackSource.Auto, Tag);
            if (string.IsNullOrEmpty(uri))
                return false;
            Stop();
            _localPlayback = true;
            _micWanted = micMix;
            _virtualMode = micMix && string.Equals(send, SendVirtual, StringComparison.OrdinalIgnoreCase);
            _micOptional = true;
            _pendingVolume = Mathf.Clamp01(volume);
            _pendingMaxSeconds = -1f;
            _pendingStart = Mathf.Max(0f, startSeconds);
            _loadGeneration++;
            _loading = true;
            _loadCo = CoroutineHost.Start(CoLoadAndBroadcast(uri, userAgent));
            return true;
        }

        public static void PlayResolved(string uri, float volume, float maxSeconds, bool localPlayback)
        {
            if (string.IsNullOrEmpty(uri))
                return;
            Stop();
            _localPlayback = localPlayback;
            _micWanted = true;   // /mic_music 与阶段音乐两条复用路径都要混入
            _virtualMode = false;   // 旧入口固定混入真实麦克风（需要麦克风在录），不切代采
            _micOptional = false;   // 广播类入口的混入是硬要求，麦克风不可用即取消
            _pendingVolume = Mathf.Clamp01(volume);
            _pendingMaxSeconds = maxSeconds;
            _loadGeneration++;
            _loading = true;
            _loadCo = CoroutineHost.Start(CoLoadAndBroadcast(uri, null));
        }

        public static void Stop()
        {
            _loadGeneration++;
            _loading = false;
            _clip = null;
            TrackFinished = null;
            _localMuted = false;
            if (_loadCo != null)
            {
                CoroutineHost.Stop(_loadCo);
                _loadCo = null;
            }
            if (_stopCo != null)
            {
                CoroutineHost.Stop(_stopCo);
                _stopCo = null;
            }
            MixActive = false;
            MixSamples = null;
            _mixToken++;
            _virtualMode = false;
            Unmount();
            RestoreBroadcastAudioProfile();
            if (_localPlayback && _source != null && _source.isPlaying)
                _source.Stop();
        }

        public static bool Seek(float seconds)
        {
            if (_clip == null || _loading)
                return false;
            float t = Mathf.Clamp(seconds, 0f, Mathf.Max(0f, _clip.length - 0.05f));
            if (_source != null && _source.clip == _clip)
                _source.time = t;
            if (MixSamples != null && MixSampleRate > 0)
                MixHead = Mathf.Clamp(AudioMix.HeadFromSeconds(t, MixOutRate()), 0, MixHeadEnd());
            return true;
        }

        public static bool SetVolume(float volume)
        {
            float v = Mathf.Clamp01(volume);
            _pendingVolume = v;
            MixVolume = v;
            if (_source != null)
                _source.volume = v;
            return true;
        }

        public static bool SetLocalAudible(bool audible)
        {
            _localMuted = !audible;
            if (_source != null && _source.clip != null)
                _source.mute = !audible;
            return true;
        }

        public static bool SetMicMix(bool enabled)
        {
            if (_clip == null || _loading)
                return false;
            if (enabled)
            {
                if (_wrapper != null || _virtualMic != null)
                    return true;   // 已在发送（混入或代采）
                if (!TryMountMic(null))
                    return false;
                if (MixSamples == null)
                {
                    var mono = AudioMix.ExtractMono(_clip, Tag);
                    if (mono == null)
                        return false;
                    int micRate = PredictMicRate(_wrapper.Real);
                    MixOutputRate = micRate;
                    _mixToken++;
                    _mixJob = AudioMix.StartResample(mono, _clip.frequency, micRate);
                    CoroutineHost.Start(CoApplyResampledMix(_mixJob, mono, _clip.frequency, _mixToken));
                    MixVolume = _pendingVolume;
                }
                else
                {
                    MixOutputRate = PredictMicRate(_wrapper.Real);
                    SyncHeadToPlayback();
                    MixVolume = _pendingVolume;
                    MixActive = true;
                }
                Log.Info(Tag, "麦克风混入已开启（挂载虚拟麦克风并应用广播音频档案）");
                return true;
            }
            if (_wrapper == null && _virtualMic == null)
                return true;
            Unmount();           // 还原管线与音频设置（含代采采集器）
            MixActive = false;   // 会话保留（本地继续播），完成判定回落到本地源
            Log.Info(Tag, "麦克风混入已关闭（采集管线还原，本地播放继续）");
            return true;
        }

        public sealed class TransportState
        {
            public string Phase;
            public float Position;    // 秒（本地源时钟；纯混流时用混入头换算）
            public float Duration;    // 秒（无会话 = 0）
            public float Volume;      // 当前响度（下次播放初值）
            public bool Mic;          // 是否在向全房发送（真实混入包装器或代采采集器已挂载）
            public bool Local;        // 本地喇叭是否出声
            public string Send;       // 发送方式：mix | virtual | local（mic 关或未发送时）
            public bool VoiceReady;   // 真实麦克风采集器是否可用（UI 的「语音未就绪」提示用）
        }

        public static TransportState Snapshot()
        {
            float duration = _clip != null ? _clip.length : 0f;
            float position = 0f;
            if (_clip != null && !_loading)
            {
                if (_source != null && _source.clip == _clip)
                    position = _source.time;
                else if (MixSamples != null && MixSampleRate > 0)
                    position = (float)AudioMix.SecondsFromHead(MixHead, MixOutRate());
            }
            return new TransportState
            {
                Phase = _clip == null ? "idle"
                    : _loading ? "loading"
                    : "playing",
                Position = position,
                Duration = duration,
                Volume = _pendingVolume,
                Mic = _wrapper != null || _virtualMic != null,
                Local = !_localMuted,
                Send = _micWanted ? (_virtualMode ? SendVirtual : SendMix) : "local",
                VoiceReady = ReadVoiceReady(),
            };
        }

        /// <summary>
        /// 真实麦克风采集器是否可用（代采模式下这仍反映系统真实状态，供 UI 提示）。
        /// </summary>
        /// <remarks>
        /// 采集器已被本引擎替换（包装器/虚拟采集器）时按「不可用」处理，避免把自身当真实设备。
        /// </remarks>
        /// <returns>真实采集器存在且正在录制时为 true。</returns>
        private static bool ReadVoiceReady()
        {
            var pipeline = ReadPipeline();
            if (pipeline == null)
                return false;
            var mic = ReadMicrophone(pipeline);
            return mic != null && !(mic is VirtualMicCapture) && !(mic is MusicMicCapture) && mic.IsRecording;
        }

        private static IEnumerator CoLoadAndBroadcast(string uri, string userAgent)
        {
            long generation = _loadGeneration;
            var request = UnityWebRequestMultimedia.GetAudioClip(uri, AudioType.UNKNOWN);
            if (!string.IsNullOrEmpty(userAgent))
                request.SetRequestHeader("User-Agent", userAgent);
            yield return request.SendWebRequest();
            if (generation != _loadGeneration)
                yield break;
            _loading = false;
            _loadCo = null;

            if (request.result != UnityWebRequest.Result.Success)
            {
                Log.Warn(Tag, $"音频加载失败: {request.error} ({uri})");
                yield break;
            }
            var clip = DownloadHandlerAudioClip.GetContent(request);
            if (clip == null)
            {
                Log.Warn(Tag, $"音频解码失败（引擎不支持该格式）: {uri}");
                yield break;
            }
            _clip = clip;

            if (_micWanted)
            {
                if (_virtualMode)
                {
                    // 代采：不要求真实麦克风在录。挂载后等 ForceReset 的 10 帧 + 管线重建，
                    // 等不到 preprocessor（不在语音频道）也不取消播放，只提示仅本地可闻。
                    if (!PrepareVirtualMix(clip))
                    {
                        if (!_micOptional)
                        {
                            Stop();
                            yield break;
                        }
                        DowngradeToLocal("代采挂载失败（语音管线不存在）");
                    }
                    else
                    {
                        yield return new WaitForSecondsRealtime(0.6f);
                        while (_mixJob != null && !_mixJob.Done)
                            yield return null;   // 重采样通常已在 0.6s 等待内完成
                        TakeResampleResult();
                        if (_virtualMic == null || !_virtualMic.HasForward)
                            Log.Warn(Tag, "虚拟麦克风已挂载，但语音管线未就绪（可能不在房间）；进房后重新播放即可发送");
                    }
                }
                else
                {
                    IMicrophoneCapture real0 = null;
                    for (int attempt = 0; attempt < 20; attempt++)
                    {
                        var pipeline = ReadPipeline();
                        real0 = pipeline == null ? null : ReadMicrophone(pipeline);
                        if (real0 != null && real0.IsRecording)
                            break;
                        real0 = null;
                        if (generation != _loadGeneration)
                            yield break;   // 等待期间来了新点播/停止：本次结果作废
                        if (_micOptional && pipeline == null)
                            break;         // 语音系统根本不存在（如主页面）：不是重启窗口，无需等待
                        if (attempt == 0)
                            Log.Info(Tag, "麦克风采集暂不可用（可能正处于管线重启窗口），0.1s 间隔重试…");
                        yield return new WaitForSecondsRealtime(0.1f);
                    }
                    if (real0 == null)
                    {
                        if (!_micOptional)
                        {
                            Log.Warn(Tag, "广播失败：麦克风采集未运行（设备不可用或语音未连接），仅取消本次广播");
                            Stop();
                            yield break;
                        }
                        DowngradeToLocal("麦克风采集未运行（设备不可用或语音未连接）");
                    }
                    else if (!PrepareMix(clip, real0))
                    {
                        if (!_micOptional)
                        {
                            Stop();
                            yield break;
                        }
                        DowngradeToLocal("混入源准备或麦克风挂载失败");
                    }
                    else
                    {
                        // 等 ForceReset 生效：约 10 帧内部延迟 + 管线重启（期间麦克风短暂断流）。
                        // 重建后的编码器才是广播码率——混入必须等它就绪，否则开头几秒仍走旧 32k 编码。
                        yield return new WaitForSecondsRealtime(0.6f);
                        while (!_mixJob.Done)
                            yield return null;   // 重采样通常已在 0.6s 等待内完成
                        TakeResampleResult();
                    }
                }
            }

            if (_localPlayback)
            {
                var src = EnsureSource();
                src.Stop();
                src.clip = clip;
                src.volume = _pendingVolume;
                src.mute = _localMuted;
                if (_pendingStart > 0f)
                    src.time = Mathf.Clamp(_pendingStart, 0f, Mathf.Max(0f, clip.length - 0.05f));
                src.Play();
            }

            if (_micWanted)
            {
                MixSamples = _pendingMono;
                _pendingMono = null;
                MixSampleRate = _pendingRate;
                MixHead = _pendingStart > 0f
                    ? Mathf.Clamp(AudioMix.HeadFromSeconds(_pendingStart, MixOutRate()), 0, MixHeadEnd())
                    : 0;
                MixVolume = _pendingVolume;
                MixActive = true;
            }
            _pendingStart = 0f;

            Log.Info(Tag, _micWanted
                ? (_localPlayback
                    ? $"虚拟麦克风广播: {uri}（响度 {_pendingVolume:0.##}，混入语音发往全房，播完自动卸载还原）"
                    : $"虚拟麦克风混流: {uri}（响度 {_pendingVolume:0.##}，仅混入发往全房、本地由调用方播放）")
                : $"随身播放器: {uri}（响度 {_pendingVolume:0.##}，纯本地播放、不混入麦克风）");
            _stopCo = CoroutineHost.Start(CoTrackClock(_pendingMaxSeconds));
        }

        private static void TakeResampleResult()
        {
            var job = _mixJob;
            _mixJob = null;
            if (job == null)
                return;
            if (job.Error != null)
            {
                Log.Warn(Tag, job.Error, "混入源重采样失败，改用原采样率混入");
                return;
            }
            _pendingMono = job.Result;
            _pendingRate = job.ResultRate;
        }

        private static IEnumerator CoApplyResampledMix(AudioMix.ResampleJob job, float[] mono, int srcRate, long token)
        {
            while (!job.Done)
            {
                yield return null;
                if (token != _mixToken)
                    yield break;
            }
            if (token != _mixToken || _wrapper == null || _clip == null)
                yield break;
            if (job.Error != null)
            {
                Log.Warn(Tag, job.Error, "混入源重采样失败，改用原采样率混入");
                MixSamples = mono;
                MixSampleRate = srcRate;
            }
            else
            {
                MixSamples = job.Result;
                MixSampleRate = job.ResultRate;
            }
            SyncHeadToPlayback();
            MixActive = true;
        }

        private static void SyncHeadToPlayback()
        {
            if (_source != null && _source.clip == _clip)
                MixHead = Mathf.Clamp(AudioMix.HeadFromSeconds(_source.time, MixOutRate()), 0, MixHeadEnd());
        }

        private static int MixOutRate()
        {
            return MixOutputRate > 0 ? MixOutputRate : MixSampleRate;
        }

        private static int MixHeadEnd()
        {
            return MixSamples == null ? 0 : AudioMix.HeadEnd(MixSamples.Length, MixSampleRate, MixOutRate());
        }

        private static int PredictMicRate(IMicrophoneCapture real)
        {
            Microphone.GetDeviceCaps(real?.Device, out int min, out int max);
            return min == 0 && max == 0 ? 48000 : Mathf.Clamp(48000, min, max);
        }

        private static bool TryMountMic(IMicrophoneCapture real)
        {
            var pipeline = ReadPipeline();
            real = real ?? (pipeline == null ? null : ReadMicrophone(pipeline));
            if (pipeline == null || real == null || !real.IsRecording)
            {
                Log.Warn(Tag, "麦克风混入开启失败：麦克风采集未运行（设备不可用或语音未连接）");
                return false;
            }
            _wrapper = new MusicMicCapture(real);
            WriteMicrophone(pipeline, _wrapper);
            ApplyBroadcastAudioProfile();
            return true;
        }

        private static bool PrepareMix(AudioClip clip, IMicrophoneCapture real)
        {
            _pendingMono = AudioMix.ExtractMono(clip, Tag);
            if (_pendingMono == null)
                return false;
            _pendingRate = clip.frequency;
            _rateMismatchLogged = false;
            int micRate = PredictMicRate(real);
            MixOutputRate = micRate;
            _mixJob = AudioMix.StartResample(_pendingMono, clip.frequency, micRate);
            return TryMountMic(real);
        }

        /// <summary>
        /// 准备代采：提取混入源 PCM，再挂载自产帧的虚拟采集器。
        /// </summary>
        /// <remarks>
        /// 不读取真实采集器，也不等待它开始录音——这正是代采存在的理由：Unity 麦克风
        /// 打不开（隐私策略/设备被占用/设备名失效）时仍能把音乐送进语音编码链。
        /// </remarks>
        /// <param name="clip">已加载的曲目。</param>
        /// <returns>准备成功时为 true；语音管线不存在时返回 false 并告警。</returns>
        private static bool PrepareVirtualMix(AudioClip clip)
        {
            _pendingMono = AudioMix.ExtractMono(clip, Tag);
            if (_pendingMono == null)
                return false;
            _pendingRate = clip.frequency;
            _rateMismatchLogged = false;
            MixOutputRate = VirtualMicRate;
            _mixJob = AudioMix.StartResample(_pendingMono, clip.frequency, VirtualMicRate);
            return TryMountVirtual();
        }

        /// <summary>
        /// 代采模式的固定输出采样率（Hz）。
        /// </summary>
        /// <remarks>
        /// 48000 与 Dissonance 的 WebRTC 预处理输出一致；预处理上游支持任意输入采样率
        /// （内部重采样），固定 48k 可省掉一次不必要的重采样。
        /// </remarks>
        private const int VirtualMicRate = 48000;

        /// <summary>
        /// 挂载代采采集器：顶替 _microphone 为 VirtualMicCapture → 应用广播音频档案。
        /// </summary>
        /// <remarks>
        /// 档案里的 ResetMicrophoneCapture 会走 ForceReset：约 10 帧后管线重新 StartCapture，
        /// 此时字段上已是虚拟采集器，StartCapture 返回 48k 格式即可建立预处理与编码器。
        /// </remarks>
        /// <returns>挂载成功时为 true；语音管线不存在时返回 false。</returns>
        private static bool TryMountVirtual()
        {
            var pipeline = ReadPipeline();
            if (pipeline == null)
            {
                Log.Warn(Tag, "代采挂载失败：语音管线不存在（语音系统未初始化）");
                return false;
            }
            _virtualReal = ReadMicrophone(pipeline);
            _virtualMic = new VirtualMicCapture(VirtualMicRate);
            WriteMicrophone(pipeline, _virtualMic);
            ApplyBroadcastAudioProfile();   // 内含 ResetMicrophoneCapture → ForceReset → 管线重建
            Log.Info(Tag, $"虚拟麦克风已挂载（{VirtualMicRate}Hz，音乐直接作为麦克风输入，不依赖真实麦克风）");
            return true;
        }
        /// <remarks>
        /// 之后仍可经 <see cref="SetMicMix"/> 在会话中开启混入（语音就绪后生效）。
        /// </remarks>
        /// <param name="reason">降级原因，写入日志。</param>
        private static void DowngradeToLocal(string reason)
        {
            _micWanted = false;
            _pendingMono = null;
            Log.Info(Tag, $"麦克风混入未启用（{reason}），本次改为纯本地播放");
        }

        private static IEnumerator CoTrackClock(float capSeconds)
        {
            float elapsed = 0f;
            while (true)
            {
                yield return null;
                elapsed += Time.unscaledDeltaTime;
                if (capSeconds > 0f && elapsed >= capSeconds)
                    break;
                if (MixActive && MixSamples != null && MixHead >= MixHeadEnd())
                    break;
                if (_localPlayback && _source != null && _source.clip != null
                    && !_source.isPlaying && elapsed > 0.5f)
                    break;
            }
            _stopCo = null;
            bool natural = !(capSeconds > 0f && elapsed >= capSeconds);
            var finished = natural ? TrackFinished : null;
            Stop();
            finished?.Invoke();
        }

        private static AudioSource EnsureSource()
        {
            if (_source != null)
                return _source;
            var go = new GameObject("DT_MicBroadcast");
            UnityEngine.Object.DontDestroyOnLoad(go);
            _source = go.AddComponent<AudioSource>();
            _source.playOnAwake = false;
            VoiceMixerHub.Route(_source, false);
            return _source;
        }

        /// <summary>
        /// 卸载：还原订阅拓扑与 _microphone 字段（混入包装器或代采采集器）。
        /// </summary>
        /// <remarks>
        /// 语音会话已重建（字段非本引擎的采集器）时跳过还原。
        /// </remarks>
        private static void Unmount()
        {
            if (_virtualMic != null)
            {
                UnmountVirtual();
                return;
            }
            if (_wrapper == null)
                return;
            var wrapper = _wrapper;
            _wrapper = null;

            var pipeline = ReadPipeline();
            var current = pipeline == null ? null : ReadMicrophone(pipeline);
            if (pipeline == null || !ReferenceEquals(current, wrapper))
            {
                Log.Info(Tag, "语音会话已重建，旧虚拟麦克风随之失效（无需还原）");
                return;
            }

            var real = wrapper.Real;
            var forward = wrapper.TakeForward();
            real.Unsubscribe(wrapper);
            if (forward != null)
                real.Subscribe(forward);
            WriteMicrophone(pipeline, real);
            RestoreBroadcastAudioProfile();
            Log.Info(Tag, "虚拟麦克风已卸载，采集管线与音频设置还原");
        }

        /// <summary>
        /// 卸载代采采集器：有真实采集器就还原字段；没有（设备本就不可用）则保留并静音。
        /// </summary>
        /// <remarks>
        /// 不能把 _microphone 写回 null：CapturePipelineManager.Update 直接读
        /// _microphone.IsRecording，没有空判（DissonanceVoip.dll 反编译核对，Update IL）。
        /// 保留静音采集器让这条链继续空转，与「真实麦克风不可用」的现状等价。
        /// </remarks>
        private static void UnmountVirtual()
        {
            var mic = _virtualMic;
            _virtualMic = null;
            var pipeline = ReadPipeline();
            var current = pipeline == null ? null : ReadMicrophone(pipeline);
            if (pipeline == null || !ReferenceEquals(current, mic))
            {
                Log.Info(Tag, "语音会话已重建，旧虚拟麦克风随之失效（无需还原）");
                return;
            }
            if (_virtualReal != null)
            {
                WriteMicrophone(pipeline, _virtualReal);
            }
            else
            {
                mic.Silence();   // 无真实设备可还原：保留采集器，停止推帧
                Log.Info(Tag, "真实麦克风不可用，保留静音虚拟采集器（游戏语音保持原状态）");
            }
            _virtualReal = null;
            RestoreBroadcastAudioProfile();
            Managers.Voice?.Comms?.ResetMicrophoneCapture();   // 管线重建回真实采集器（或静音）
            Log.Info(Tag, "虚拟麦克风已卸载，音频设置还原");
        }

        private static object ReadPipeline()
        {
            var comms = Managers.Voice?.Comms;
            if (comms == null)
                return null;
            try
            {
                return CaptureField?.GetValue(comms);
            }
            catch (Exception ex)
            {
                Log.Warn(Tag, ex, "读取语音捕获管线失败");
                return null;
            }
        }

        private static IMicrophoneCapture ReadMicrophone(object pipeline)
        {
            try
            {
                _microphoneField ??= AccessTools.Field(pipeline.GetType(), "_microphone");
                return _microphoneField?.GetValue(pipeline) as IMicrophoneCapture;
            }
            catch (Exception ex)
            {
                Log.Warn(Tag, ex, "读取麦克风采集器失败");
                return null;
            }
        }

        private static void WriteMicrophone(object pipeline, IMicrophoneCapture value)
        {
            try
            {
                _microphoneField.SetValue(pipeline, value);
            }
            catch (Exception ex)
            {
                Log.Error(Tag, ex, "写入麦克风采集器失败");
            }
        }

        private static void ApplyBroadcastAudioProfile()
        {
            try
            {
                var vs = VoiceSettings.Instance;
                if (vs != null)
                {
                    _savedDenoise = vs.DenoiseAmount;
                    _savedAec = vs.AecSuppressionAmount;
                    _savedRnnoise = vs.BackgroundSoundRemovalEnabled;
                    vs.DenoiseAmount = NoiseSuppressionLevels.Disabled;
                    vs.AecSuppressionAmount = AecSuppressionLevels.Disabled;
                    vs.BackgroundSoundRemovalEnabled = false;
                }
                _savedCaptureGain = CaptureOutputGain.Value;
                if (_savedCaptureGain != 1f)
                    CaptureOutputGain.Value = 1f;
                _savedOpusBps = OpusBitrateOverride.Bps;
                OpusBitrateOverride.Bps = BroadcastOpusBps;
                _profileTouched = true;
                _opusAudioWanted = true;
                _opusAudioApplied = false;
                _lastOpusHandle = IntPtr.Zero;
                Managers.Voice?.Comms?.ResetMicrophoneCapture();
                Log.Info(Tag, $"广播音频档案已应用：语音降噪/回声消除关停、Opus {BroadcastOpusBps}bps（原 {_savedOpusBps}bps），结束后自动还原");
            }
            catch (Exception ex)
            {
                Log.Warn(Tag, ex, "应用广播音频档案失败（广播继续）");
            }
        }

        private static void RestoreBroadcastAudioProfile()
        {
            if (!_profileTouched)
                return;
            _profileTouched = false;
            try
            {
                var vs = VoiceSettings.Instance;
                if (vs != null)
                {
                    vs.DenoiseAmount = _savedDenoise;
                    vs.AecSuppressionAmount = _savedAec;
                    vs.BackgroundSoundRemovalEnabled = _savedRnnoise;
                }
                CaptureOutputGain.Value = _savedCaptureGain;
                OpusBitrateOverride.Bps = _savedOpusBps;
                _opusAudioWanted = false;
                Managers.Voice?.Comms?.ResetMicrophoneCapture();
                Log.Info(Tag, "音频设置与 Opus 码率已还原");
            }
            catch (Exception ex)
            {
                Log.Warn(Tag, ex, "还原音频设置失败");
            }
        }

        internal static void EnsureOpusAudioApplication()
        {
            if (!_opusAudioWanted)
                return;
            if (!TryGetNativeOpusHandle(out var handle))
                return;
            if (handle == _lastOpusHandle)
                return;
            _lastOpusHandle = handle;
            dissonance_opus_encoder_ctl_in(handle, OpusCtlSetApplication, OpusAppAudio);
            dissonance_opus_encoder_ctl_out(handle, OpusCtlGetApplication, out var readBack);
            _opusAudioApplied = readBack == OpusAppAudio;
            if (_opusAudioApplied)
                Log.Info(Tag, "Opus 编码模式已切至 Audio（高频不再被语音模式压制）");
            else
                Log.Warn(Tag, $"Opus 编码模式切换失败（读回 {readBack}），降级 96k VOIP 继续广播");
        }

        private static bool TryGetNativeOpusHandle(out IntPtr handle)
        {
            handle = IntPtr.Zero;
            if (_handleProbeBroken)
                return false;
            var chain = new List<string>();
            try
            {
                var pipeline = ReadPipeline();
                if (pipeline == null)
                    return false;
                chain.Add(pipeline.GetType().FullName);
                _encPipelineField ??= AccessTools.Field(pipeline.GetType(), "_encoder");
                var encPipeline = _encPipelineField?.GetValue(pipeline);
                if (encPipeline == null)
                    return ProbeBroken(chain, "管线对象无 _encoder 字段或为空");
                chain.Add(encPipeline.GetType().FullName);
                _lockedEncField ??= AccessTools.Field(encPipeline.GetType(), "_encoder");
                var locked = _lockedEncField?.GetValue(encPipeline);
                if (locked == null)
                    return ProbeBroken(chain, "编码器管线无 _encoder 字段或为空");
                chain.Add(locked.GetType().FullName);
                var voiceEncField = AccessTools.Field(locked.GetType(), "_value");
                var voiceEncoder = voiceEncField?.GetValue(locked);
                if (voiceEncoder == null)
                    return ProbeBroken(chain, "锁定值无 _value 字段或为空");
                chain.Add(voiceEncoder.GetType().FullName);
                _nativeEncField ??= AccessTools.Field(voiceEncoder.GetType(), "_encoder");
                var native = _nativeEncField?.GetValue(voiceEncoder);
                if (native == null)
                    return ProbeBroken(chain, $"{voiceEncoder.GetType().Name} 无 _encoder 字段或为空");
                chain.Add(native.GetType().FullName);
                var nativeLockedField = AccessTools.Field(native.GetType(), "_encoder");
                var nativeLocked = nativeLockedField?.GetValue(native);
                if (nativeLocked == null)
                    return ProbeBroken(chain, $"{native.GetType().Name} 无 _encoder 字段或为空");
                chain.Add(nativeLocked.GetType().FullName);
                var handleField = AccessTools.Field(nativeLocked.GetType(), "_value");
                if (handleField == null)
                    return ProbeBroken(chain, $"{nativeLocked.GetType().Name} 无 _value 字段");
                handle = (IntPtr)handleField.GetValue(nativeLocked)!;
                return handle != IntPtr.Zero;
            }
            catch (Exception ex)
            {
                Log.Warn(Tag, "获取 Opus 原生句柄失败: " + ex + " | 反射链: " + string.Join(" → ", chain));
                return false;
            }
        }

        private static bool ProbeBroken(List<string> chain, string reason)
        {
            _handleProbeBroken = true;
            Log.Warn(Tag, $"Opus 原生句柄探测失败：{reason}（实机 DissonanceVoip 与反编译基准不一致）" +
                          $"——降级 96k VOIP 继续广播。反射链: {string.Join(" → ", chain)}");
            return false;
        }

        /// <summary>
        /// 代采采集器：对外是 IMicrophoneCapture，对内每帧按墙钟节奏把音乐 PCM 填成一帧
        /// 推给下游（WebRTC 预处理 → Opus 编码 → 全房）。不读取 Unity 麦克风，因此
        /// Microphone.Start 失败（设备打不开）不影响它。
        /// </summary>
        /// <remarks>
        /// 管线每帧调 UpdateSubscribers（Dissonance CapturePipelineManager.Update 反编译核对），
        /// 在此推送。推送节奏必须按墙钟配额（_budget）：每帧固定推一帧会在 60/144fps 下把音乐放快。
        /// 帧长取 20ms（48000Hz → 960 样本），与 BasicMicrophoneCapture 的 _frame 一致
        /// （DissonanceVoip BasicMicrophoneCapture.StartCapture IL：0.02 * frequency）。
        /// </remarks>
        private sealed class VirtualMicCapture : IMicrophoneCapture, IMicrophoneDeviceList
        {
            private readonly int _rate;
            private float[] _frame;
            private WaveFormat _format;
            private double _budget;      // 墙钟换算出的待推样本数（不足一帧时累积）
            private bool _started;
            private bool _silenced;      // 卸载时无真实设备可还原：停止推帧
            private IMicrophoneSubscriber _forward;

            /// <param name="rate">输出采样率（Hz），固定 48000。</param>
            internal VirtualMicCapture(int rate)
            {
                _rate = rate > 0 ? rate : 48000;
            }

            public bool IsRecording => true;   // 管线只在 IsRecording 为真时才拉帧
            public string Device => "DT_VirtualMic";
            public TimeSpan Latency => TimeSpan.FromMilliseconds(20);

            /// <summary>下游（preprocessor）是否已接上；不在语音频道时可能一直为空。</summary>
            internal bool HasForward => _forward != null && !_silenced;

            /// <summary>卸载时无真实采集器可还原：保留对象但停止推帧（管线继续空转）。</summary>
            internal void Silence()
            {
                _silenced = true;
                _forward = null;
                _started = false;
            }

            /// <param name="name">设备名（不使用，代采没有真实设备）。</param>
            /// <returns>固定的 48kHz 单声道输出格式。</returns>
            public WaveFormat StartCapture(string name)
            {
                int frameSize = Mathf.Max(1, _rate / 50);   // 20ms
                if (_frame == null || _frame.Length != frameSize)
                    _frame = new float[frameSize];
                if (_format == null || _format.SampleRate != _rate)
                    _format = new WaveFormat(_rate, 1);
                _budget = 0;
                _started = !_silenced;
                return _format;
            }

            public void StopCapture()
            {
                _started = false;
                _forward = null;
            }

            public void GetDevices(List<string> output) { }

            public void Subscribe(IMicrophoneSubscriber listener)
            {
                _forward = listener;
            }

            public bool Unsubscribe(IMicrophoneSubscriber listener)
            {
                if (!ReferenceEquals(_forward, listener))
                    return false;
                _forward = null;
                return true;
            }

            public bool UpdateSubscribers()
            {
                if (!_started || _silenced || _forward == null || _frame == null)
                {
                    _budget = 0;
                    return false;
                }
                _budget += Time.unscaledDeltaTime * _rate;
                while (_budget >= _frame.Length)
                {
                    _budget -= _frame.Length;
                    if (!AudioMix.FillFrame(MixSamples, MixSampleRate, MixVolume, ref MixHead, _frame, _rate))
                    {
                        MixActive = false;   // 音乐播完：停止混入，完成判定回落到本地源/时钟
                        break;
                    }
                    _forward.ReceiveMicrophoneData(new ArraySegment<float>(_frame), _format);
                }
                return false;   // false = 不请求管线重置
            }
        }

        /// <summary>
        /// 虚拟麦克风包装器：对外是 IMicrophoneCapture（顶替管线上的采集器），对内以
        /// IMicrophoneSubscriber 订阅真实采集器——真实帧先到包装器、混入音乐、再转发原下游
        /// （WebRTC 预处理管线）。
        /// </summary>
        /// <remarks>
        /// 订阅侧"吞掉"管线对 preprocessor 的直连；管线重启会重新
        /// Subscribe 新 preprocessor，这里先摘旧再挂新（幂等）。同时实现 IMicrophoneDeviceList
        /// 防止任何 cast 使用点踩空（BasicMicrophoneCapture 实现了该接口）。全链路 Unity 主线程。
        /// </remarks>
        private sealed class MusicMicCapture : IMicrophoneCapture, IMicrophoneSubscriber, IMicrophoneDeviceList
        {
            internal readonly IMicrophoneCapture Real;
            private IMicrophoneSubscriber _forward;

            internal MusicMicCapture(IMicrophoneCapture real)
            {
                Real = real ?? throw new ArgumentNullException(nameof(real));
            }

            public bool IsRecording => Real.IsRecording;
            public string Device => Real.Device;
            public TimeSpan Latency => Real.Latency;
            public WaveFormat StartCapture(string name) => Real.StartCapture(name);
            public void StopCapture() => Real.StopCapture();
            public bool UpdateSubscribers() => Real.UpdateSubscribers();
            public void GetDevices(List<string> output) => (Real as IMicrophoneDeviceList)?.GetDevices(output);

            public void Subscribe(IMicrophoneSubscriber listener)
            {
                if (_forward != null)
                    Real.Unsubscribe(this);
                _forward = listener;
                Real.Subscribe(this);
            }

            public bool Unsubscribe(IMicrophoneSubscriber listener)
            {
                if (!ReferenceEquals(listener, _forward))
                    return Real.Unsubscribe(listener);
                _forward = null;
                return Real.Unsubscribe(this);
            }

            internal IMicrophoneSubscriber TakeForward()
            {
                var f = _forward;
                _forward = null;
                return f;
            }

            void IMicrophoneSubscriber.ReceiveMicrophoneData(ArraySegment<float> buffer, WaveFormat format)
            {
                if (MixActive)
                {
                    EnsureOpusAudioApplication();
                    MixOutputRate = format.SampleRate;
                    if (format.SampleRate != MixSampleRate && !_rateMismatchLogged)
                    {
                        _rateMismatchLogged = true;
                        Log.Warn(Tag, $"麦克风输出采样率 {format.SampleRate}Hz 与混入源 {MixSampleRate}Hz 不一致，改用线性插值混入（音质下降）");
                    }
                    MixActive = AudioMix.MixInto(MixSamples, MixSampleRate, MixVolume,
                        ref MixHead, buffer, format.SampleRate);
                }
                _forward?.ReceiveMicrophoneData(buffer, format);
            }

            void IMicrophoneSubscriber.Reset()
            {
                _forward?.Reset();
            }
        }
    }
}
