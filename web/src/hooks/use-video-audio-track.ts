import { useCallback, useEffect, useRef, useState } from "react";

import { detectVideoAudioTrack, detectVideoAudioTrackFromUrl } from "@/lib/video-poster";
import { resolveEffectiveVideoHasAudio } from "@/lib/video-player-policy";

export function useVideoAudioTrack(src: string, hasAudio?: boolean) {
    const [detectedHasAudio, setDetectedHasAudio] = useState<boolean | undefined>(undefined);
    const audioProbeGenerationRef = useRef(0);
    const urlProbedGenerationRef = useRef(-1);

    useEffect(() => {
        setDetectedHasAudio(undefined);
        audioProbeGenerationRef.current += 1;
        urlProbedGenerationRef.current = -1;
    }, [src]);

    const probeVideoAudio = useCallback(
        (video?: HTMLVideoElement | null, options?: { elementOnly?: boolean }) => {
            const detected = video
                ? detectVideoAudioTrack(video, options?.elementOnly ? { allowCaptureStream: false } : undefined)
                : undefined;
            if (detected !== undefined) {
                setDetectedHasAudio(detected);
                return;
            }
            if (options?.elementOnly) return;
            const generation = audioProbeGenerationRef.current;
            if (urlProbedGenerationRef.current === generation) return;
            urlProbedGenerationRef.current = generation;
            void detectVideoAudioTrackFromUrl(src).then((remoteDetected) => {
                if (generation === audioProbeGenerationRef.current && remoteDetected !== undefined) {
                    setDetectedHasAudio(remoteDetected);
                }
            });
        },
        [src],
    );

    const effectiveHasAudio = resolveEffectiveVideoHasAudio(hasAudio, detectedHasAudio);
    return {
        detectedHasAudio,
        effectiveHasAudio,
        noAudio: effectiveHasAudio === false,
        probeVideoAudio,
    };
}
