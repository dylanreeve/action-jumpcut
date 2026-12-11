import {
  childInt,
  childText,
  cloneNode,
  findChild,
  findChildren,
  makeNode,
  parseXml,
  serializeNode,
  setOrCreateChildText,
} from "./xml.mjs";

function parseRateNode(
  rateNode,
  fallback = { timebase: 25, ntsc: false, exactFps: 25 },
) {
  if (!rateNode) return { ...fallback };
  const timebase = childInt(rateNode, "timebase", fallback.timebase);
  const ntsc =
    childText(
      rateNode,
      "ntsc",
      fallback.ntsc ? "TRUE" : "FALSE",
    ).toUpperCase() === "TRUE";
  const exactFps = ntsc ? (timebase * 1000) / 1001 : timebase;
  return { timebase, ntsc, exactFps };
}

function findSequenceNode(root) {
  if (root.tag === "sequence") return root;
  const direct = findChild(root, "sequence");
  if (direct) return direct;
  for (const child of root.children || []) {
    const found = findSequenceNode(child);
    if (found) return found;
  }
  return null;
}

function registerFilesRecursive(node, fileRegistry) {
  if (!node || !node.children) return;
  if (node.tag === "file" && node.attrs?.id && node.children.length > 0) {
    if (!fileRegistry.has(node.attrs.id)) {
      fileRegistry.set(node.attrs.id, cloneNode(node));
    }
  }
  for (const child of node.children) {
    registerFilesRecursive(child, fileRegistry);
  }
}

function parseTrackClipItems(trackNode, defaultRate) {
  const items = [];
  for (const itemNode of findChildren(trackNode, "clipitem")) {
    const id = itemNode.attrs?.id || "";
    const fileNode = findChild(itemNode, "file");
    const links = findChildren(itemNode, "link").map((lnk) => ({
      linkclipref: childText(lnk, "linkclipref", ""),
      mediatype: childText(lnk, "mediatype", ""),
    }));

    items.push({
      id,
      name: childText(itemNode, "name", id),
      enabled: childText(itemNode, "enabled", "TRUE").toUpperCase() !== "FALSE",
      start: childInt(itemNode, "start", 0),
      end: childInt(itemNode, "end", 0),
      inFrame: childInt(itemNode, "in", 0),
      outFrame: childInt(itemNode, "out", 0),
      duration: childInt(itemNode, "duration", 0),
      rate: parseRateNode(findChild(itemNode, "rate"), defaultRate),
      fileId: fileNode?.attrs?.id || null,
      links,
      node: itemNode,
    });
  }
  return items;
}

/**
 * Parse a DaVinci Resolve FCP 7 XML (xmeml) document into a structured timeline model.
 *
 * @param {string} xmlText
 */
export function parseResolveXml(xmlText) {
  const root = parseXml(xmlText);
  const sequenceNode = findSequenceNode(root);
  if (!sequenceNode) {
    throw new Error("Could not find <sequence> element in XML timeline.");
  }

  const sequenceName = childText(sequenceNode, "name", "Timeline");
  const sequenceDurationFrames = childInt(sequenceNode, "duration", 0);
  const sequenceRate = parseRateNode(findChild(sequenceNode, "rate"));
  const mediaNode = findChild(sequenceNode, "media");
  if (!mediaNode) {
    throw new Error("Sequence XML is missing <media> element.");
  }

  const fileRegistry = new Map();
  registerFilesRecursive(sequenceNode, fileRegistry);

  const videoNode = findChild(mediaNode, "video");
  const audioNode = findChild(mediaNode, "audio");

  const videoTracks = videoNode
    ? findChildren(videoNode, "track").map((t) => ({
        node: t,
        clipitems: parseTrackClipItems(t, sequenceRate),
      }))
    : [];

  const audioTracks = audioNode
    ? findChildren(audioNode, "track").map((t) => ({
        node: t,
        clipitems: parseTrackClipItems(t, sequenceRate),
      }))
    : [];

  // Extract unique cut boundary timestamps (seconds) from primary enabled video track
  const boundaryFrames = new Set();
  const primaryClips = videoTracks[0]?.clipitems || [];
  const clipSummaries = [];

  for (const clip of primaryClips) {
    if (!clip.enabled || clip.end <= clip.start) continue;
    if (clip.start > 0) boundaryFrames.add(clip.start);
    if (clip.end < sequenceDurationFrames) boundaryFrames.add(clip.end);

    const fileDef = clip.fileId ? fileRegistry.get(clip.fileId) : null;
    clipSummaries.push({
      id: clip.id,
      name: clip.name,
      startFrame: clip.start,
      endFrame: clip.end,
      startSec: clip.start / sequenceRate.exactFps,
      endSec: clip.end / sequenceRate.exactFps,
      pathurl: fileDef ? childText(fileDef, "pathurl", "") : "",
    });
  }

  const cutBoundariesSec = Array.from(boundaryFrames)
    .sort((a, b) => a - b)
    .map((f) => f / sequenceRate.exactFps);

  return {
    version: root.attrs?.version || "5",
    root,
    sequenceNode,
    sequenceName,
    sequenceDurationFrames,
    sequenceRate,
    fileRegistry,
    videoNode,
    audioNode,
    videoTracks,
    audioTracks,
    cutBoundariesSec,
    clipSummaries,
  };
}

function buildSlicedClipNode(origClip, params) {
  const {
    newId,
    outStart,
    outEnd,
    newIn,
    newOut,
    fileRegistry,
    emittedFileIds,
    links,
  } = params;

  const node = cloneNode(origClip.node);
  node.attrs = { ...node.attrs, id: newId };

  setOrCreateChildText(node, "start", outStart);
  setOrCreateChildText(node, "end", outEnd);
  setOrCreateChildText(node, "in", newIn);
  setOrCreateChildText(node, "out", newOut);

  // Replace <file> with full definition on first emission, or <file id="..."/> thereafter
  const fileIdx = node.children.findIndex((c) => c.tag === "file");
  if (fileIdx !== -1 && origClip.fileId) {
    if (
      !emittedFileIds.has(origClip.fileId) &&
      fileRegistry.has(origClip.fileId)
    ) {
      emittedFileIds.add(origClip.fileId);
      node.children[fileIdx] = cloneNode(fileRegistry.get(origClip.fileId));
    } else {
      node.children[fileIdx] = makeNode("file", "", { id: origClip.fileId });
    }
  }

  // Replace <link> elements with updated slice IDs
  node.children = node.children.filter((c) => c.tag !== "link");
  const commentsIdx = node.children.findIndex((c) => c.tag === "comments");
  const linkNodes = links.map((lnk) => {
    const children = [makeNode("linkclipref", lnk.id)];
    if (lnk.mediatype) {
      children.push(makeNode("mediatype", lnk.mediatype));
    }
    return makeNode("link", "", {}, children);
  });

  if (commentsIdx !== -1) {
    node.children.splice(commentsIdx, 0, ...linkNodes);
  } else {
    node.children.push(...linkNodes);
  }

  return node;
}

function createEmptyTrackFrom(origTrackNode, clipNodes) {
  const preservedMeta = (origTrackNode.children || [])
    .filter((c) => c.tag !== "clipitem")
    .map(cloneNode);

  return makeNode("track", "", { ...origTrackNode.attrs }, [
    ...clipNodes,
    ...preservedMeta,
  ]);
}

/**
 * Slice a parsed Resolve XML timeline around detected events of interest,
 * preserving project/clipitem rate vs source file rate (e.g. 50fps in 25fps timeline).
 *
 * @param {ReturnType<parseResolveXml>} parsedTimeline
 * @param {Array<{ startSec: number, endSec: number, peakSec?: number, peakScore?: number }>} events
 * @param {{
 *   sequenceName?: string,
 *   gapSec?: number,
 *   includeMarkers?: boolean
 * }} [options]
 */
export function sliceResolveXml(parsedTimeline, events, options = {}) {
  const seqRate = parsedTimeline.sequenceRate;
  const seqFps = seqRate.exactFps;
  const gapFrames = Math.max(0, Math.round((options.gapSec || 0) * seqFps));
  const includeMarkers = options.includeMarkers !== false;
  const sequenceName =
    options.sequenceName || `${parsedTimeline.sequenceName} - Highlights`;

  const outVideoTracks = parsedTimeline.videoTracks.map(() => []);
  const outAudioTracks = parsedTimeline.audioTracks.map(() => []);
  const emittedFileIds = new Set();
  const markers = [];
  const sliceSummaries = [];

  let cursorFrame = 0;
  let sliceCounter = 0;
  let eventNumber = 0;

  for (const ev of events) {
    const evStartFrame = Math.max(0, Math.round(ev.startSec * seqFps));
    const evEndFrame = Math.min(
      parsedTimeline.sequenceDurationFrames,
      Math.round(ev.endSec * seqFps),
    );
    if (evEndFrame <= evStartFrame) continue;

    const hasOverlap = parsedTimeline.videoTracks.some((vt) =>
      vt.clipitems.some(
        (c) => c.enabled && c.end > evStartFrame && c.start < evEndFrame,
      ),
    );
    if (!hasOverlap) continue;

    eventNumber += 1;
    if (eventNumber > 1 && gapFrames > 0) {
      cursorFrame += gapFrames;
    }

    const eventOutStart = cursorFrame;
    const eventSpanFrames = evEndFrame - evStartFrame;
    const videoSlicesForEvent = [];

    for (let vtIdx = 0; vtIdx < parsedTimeline.videoTracks.length; vtIdx += 1) {
      const vt = parsedTimeline.videoTracks[vtIdx];
      for (const vClip of vt.clipitems) {
        if (
          !vClip.enabled ||
          vClip.end <= evStartFrame ||
          vClip.start >= evEndFrame
        ) {
          continue;
        }

        const overlapStart = Math.max(evStartFrame, vClip.start);
        const overlapEnd = Math.min(evEndFrame, vClip.end);
        if (overlapEnd <= overlapStart) continue;

        const scale = vClip.rate.exactFps / seqFps;
        const newIn =
          vClip.inFrame + Math.round((overlapStart - vClip.start) * scale);
        const newOut =
          vClip.inFrame + Math.round((overlapEnd - vClip.start) * scale);
        if (newOut <= newIn) continue;

        const outStart = eventOutStart + (overlapStart - evStartFrame);
        const outEnd = eventOutStart + (overlapEnd - evStartFrame);

        sliceCounter += 1;
        const newVideoId = `jumpcut-v${vtIdx + 1}-${sliceCounter}`;

        const linkedAudioIds = new Set(
          vClip.links
            .map((l) => l.linkclipref)
            .filter((ref) => ref && ref !== vClip.id),
        );
        const matchedAudioSlices = [];

        for (
          let atIdx = 0;
          atIdx < parsedTimeline.audioTracks.length;
          atIdx += 1
        ) {
          const at = parsedTimeline.audioTracks[atIdx];
          for (const aClip of at.clipitems) {
            if (!aClip.enabled) continue;
            const isLinked =
              linkedAudioIds.has(aClip.id) ||
              aClip.links.some((l) => l.linkclipref === vClip.id);
            if (!isLinked) continue;
            if (aClip.end <= overlapStart || aClip.start >= overlapEnd)
              continue;

            const aOverlapStart = Math.max(overlapStart, aClip.start);
            const aOverlapEnd = Math.min(overlapEnd, aClip.end);
            if (aOverlapEnd <= aOverlapStart) continue;

            const aScale = aClip.rate.exactFps / seqFps;
            const aNewIn =
              aClip.inFrame +
              Math.round((aOverlapStart - aClip.start) * aScale);
            const aNewOut =
              aClip.inFrame + Math.round((aOverlapEnd - aClip.start) * aScale);
            if (aNewOut <= aNewIn) continue;

            const newAudioId = `jumpcut-a${atIdx + 1}-${sliceCounter}-${matchedAudioSlices.length + 1}`;
            matchedAudioSlices.push({
              atIdx,
              aClip,
              newAudioId,
              outStart: eventOutStart + (aOverlapStart - evStartFrame),
              outEnd: eventOutStart + (aOverlapEnd - evStartFrame),
              newIn: aNewIn,
              newOut: aNewOut,
            });
          }
        }

        const linkList = [
          { id: newVideoId, mediatype: "video" },
          ...matchedAudioSlices.map((m) => ({
            id: m.newAudioId,
            mediatype: "",
          })),
        ];

        const vNode = buildSlicedClipNode(vClip, {
          newId: newVideoId,
          outStart,
          outEnd,
          newIn,
          newOut,
          fileRegistry: parsedTimeline.fileRegistry,
          emittedFileIds,
          links: linkList,
        });
        outVideoTracks[vtIdx].push(vNode);

        for (const m of matchedAudioSlices) {
          const aLinks = [
            { id: newVideoId, mediatype: "video" },
            ...matchedAudioSlices.map((other) => ({
              id: other.newAudioId,
              mediatype: "",
            })),
          ];
          const aNode = buildSlicedClipNode(m.aClip, {
            newId: m.newAudioId,
            outStart: m.outStart,
            outEnd: m.outEnd,
            newIn: m.newIn,
            newOut: m.newOut,
            fileRegistry: parsedTimeline.fileRegistry,
            emittedFileIds,
            links: aLinks,
          });
          outAudioTracks[m.atIdx].push(aNode);
        }

        if (vtIdx === 0) {
          videoSlicesForEvent.push({
            eventNumber,
            clipName: vClip.name,
            startFrame: outStart,
            endFrame: outEnd,
            inFrame: newIn,
            outFrame: newOut,
            peakScore: ev.peakScore ?? 0,
          });
        }
      }
    }

    sliceSummaries.push(...videoSlicesForEvent);
    cursorFrame = eventOutStart + eventSpanFrames;

    if (includeMarkers && typeof ev.peakSec === "number") {
      const peakTimelineFrame = Math.round(ev.peakSec * seqFps);
      const markerFrame =
        eventOutStart +
        Math.max(
          0,
          Math.min(eventSpanFrames - 1, peakTimelineFrame - evStartFrame),
        );
      markers.push(
        makeNode("marker", "", {}, [
          makeNode(
            "comment",
            `Peak motion score: ${(ev.peakScore ?? 0).toFixed(1)}`,
          ),
          makeNode("name", `Motion ${eventNumber}`),
          makeNode("in", markerFrame),
          makeNode("out", -1),
        ]),
      );
    }
  }

  const timelineDurationFrames = cursorFrame;

  const outRoot = cloneNode(parsedTimeline.root);
  const outSeq = findSequenceNode(outRoot);
  setOrCreateChildText(outSeq, "name", sequenceName);
  setOrCreateChildText(outSeq, "duration", timelineDurationFrames);
  setOrCreateChildText(outSeq, "in", -1);
  setOrCreateChildText(outSeq, "out", -1);

  outSeq.children = outSeq.children.filter((c) => c.tag !== "marker");
  outSeq.children.push(...markers);

  const outMedia = findChild(outSeq, "media");
  const outVideo = findChild(outMedia, "video");
  if (outVideo) {
    let trackIdx = 0;
    outVideo.children = outVideo.children.map((child) => {
      if (child.tag !== "track") return child;
      const replaced = createEmptyTrackFrom(
        child,
        outVideoTracks[trackIdx] || [],
      );
      trackIdx += 1;
      return replaced;
    });
  }

  const outAudio = findChild(outMedia, "audio");
  if (outAudio) {
    let trackIdx = 0;
    outAudio.children = outAudio.children.map((child) => {
      if (child.tag !== "track") return child;
      const replaced = createEmptyTrackFrom(
        child,
        outAudioTracks[trackIdx] || [],
      );
      trackIdx += 1;
      return replaced;
    });
  }

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE xmeml>",
    serializeNode(outRoot, ""),
    "",
  ].join("\n");

  return {
    xml,
    sequenceName,
    timelineDurationFrames,
    clipCount: sliceSummaries.length,
    slices: sliceSummaries,
  };
}
