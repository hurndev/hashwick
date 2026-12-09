//! Reassembly of randomly sampled listings back into the seller's original file(s).
//!
//! When a listing is published with random sampling, the original content is never stored as
//! one blob: the seller's browser splits it into encrypted slice artifacts plus a
//! `container-shell` ZIP that holds the static container assets and a reassembly manifest
//! (`__hashwick_manifest__.json`). This module ports the browser reassembler
//! (`apps/web/src/lib/randomSampling.ts`) so the desktop and CLI clients write the original
//! file(s) after purchase instead of dumping the raw slice artifacts.
//!
//! Supported manifest entries: `epub`, `cbz`, `file`, `raw`, `framed-audio`, `webm`, `fmp4`.
//! `image-strips` and `pdf` reassembly is not ported yet; those entries fail loudly instead of
//! silently writing partial slices.

use std::collections::{HashMap, HashSet};
use std::io::Read as _;
use std::io::Write as _;

use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use serde::Deserialize;

use crate::error::ClientError;

/// Manifest entry name inside every sampling container shell.
pub const CONTAINER_MANIFEST_ENTRY: &str = "__hashwick_manifest__.json";

/// One original file rebuilt from a sampling shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReassembledFile {
    pub filename: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

// ---------------------------------------------------------------------------------------------
// Manifest types (mirror `ContainerReassemblyManifest` / `BundleManifest` in randomSampling.ts)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShellManifest {
    version: u32,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    original_filename: Option<String>,
    #[serde(default)]
    original_mime_type: Option<String>,
    #[serde(default)]
    epub_chapters: Option<Vec<EpubChapterRecipe>>,
    #[serde(default)]
    cbz_pages: Option<Vec<CbzPageRecipe>>,
    #[serde(default)]
    entry_order: Option<Vec<String>>,
    #[serde(default)]
    entries: Option<Vec<BundleManifestEntry>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpubChapterRecipe {
    zip_path: String,
    prefix: String,
    suffix: String,
    slice_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CbzPageRecipe {
    slice_id: String,
    zip_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AudioSliceRef {
    slice_id: String,
    strip_prefix_bytes: usize,
    #[serde(default)]
    ogg_start_seq: Option<u32>,
    #[serde(default)]
    ogg_last_header_type: Option<u8>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ByteSliceRef {
    slice_id: String,
    strip_prefix_bytes: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fmp4SliceRef {
    slice_id: String,
    strip_prefix_bytes: usize,
    #[serde(default)]
    track_base_decode_times: Option<Vec<TrackDecodeTime>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackDecodeTime {
    track_id: u32,
    base_decode_time: String,
}

/// Per-file recipe in a multi-file `bundle` shell (`BundleManifestEntry` in randomSampling.ts).
// Fields of not-yet-supported kinds (and unused metadata of supported ones) exist for manifest
// parity; they are parsed so unknown shells stay readable, and read where reassembly uses them.
#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum BundleManifestEntry {
    Epub {
        entry_id: String,
        filename: String,
        mime_type: String,
        chapters: Vec<EpubChapterRecipe>,
        entry_order: Vec<String>,
    },
    Cbz {
        entry_id: String,
        filename: String,
        mime_type: String,
        pages: Vec<CbzPageRecipe>,
        entry_order: Vec<String>,
    },
    File {
        entry_id: String,
        filename: String,
        mime_type: String,
        slice_ids: Vec<String>,
    },
    Raw {
        entry_id: String,
        filename: String,
        mime_type: String,
        artifact_id: String,
    },
    FramedAudio {
        entry_id: String,
        filename: String,
        mime_type: String,
        format: String,
        has_prefix: bool,
        has_suffix: bool,
        slices: Vec<AudioSliceRef>,
    },
    Webm {
        entry_id: String,
        filename: String,
        mime_type: String,
        has_prefix: bool,
        has_suffix: bool,
        slices: Vec<ByteSliceRef>,
    },
    Fmp4 {
        entry_id: String,
        filename: String,
        mime_type: String,
        has_suffix: bool,
        slices: Vec<Fmp4SliceRef>,
    },
    /// Present so v2 shells keep parsing; reassembly is not ported yet.
    ImageStrips {
        entry_id: String,
        filename: String,
        mime_type: String,
        #[serde(default)]
        strips: Vec<serde_json::Value>,
    },
    /// Present so v2 shells keep parsing; reassembly is not ported yet.
    Pdf {
        entry_id: String,
        filename: String,
        mime_type: String,
        slice_ids: Vec<String>,
    },
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/// Reassemble a sampling shell of any version into the original file(s):
/// a single EPUB/CBZ (or single-file bundle) yields that file directly, a multi-file bundle
/// yields one `hashwick-bundle.zip` containing every original file.
///
/// `decrypted` maps artifact IDs (slices, shell-adjacent raw artifacts) to their verified
/// plaintext, exactly like the browser's `reassembleRandomSampling`.
pub fn reassemble_random_sampling(
    shell_bytes: &[u8],
    decrypted: &HashMap<String, Vec<u8>>,
) -> Result<Vec<ReassembledFile>, ClientError> {
    let shell = unzip_entries(shell_bytes)?;
    let manifest_bytes = shell
        .get(CONTAINER_MANIFEST_ENTRY)
        .ok_or_else(|| shell_error("container shell is missing reassembly manifest"))?;
    let manifest: ShellManifest = serde_json::from_slice(manifest_bytes)
        .map_err(|error| shell_error(format!("reassembly manifest is not valid JSON: {error}")))?;

    let files = match manifest.version {
        1 => vec![build_v1_file(&manifest, &shell, decrypted)?],
        2 => {
            let entries = manifest
                .entries
                .as_ref()
                .ok_or_else(|| shell_error("bundle manifest has no entries"))?;
            let mut built = Vec::with_capacity(entries.len());
            for entry in entries {
                built.push(build_bundle_entry(entry, &shell, decrypted)?);
            }
            built
        }
        version => {
            return Err(shell_error(format!(
                "unsupported reassembly manifest version {version}"
            )))
        }
    };

    if files.is_empty() {
        return Err(shell_error("the sample bundle did not contain any files"));
    }
    if files.len() == 1 {
        return Ok(files);
    }

    // Multi-file bundle: one deterministic ZIP with every original file (matching the web).
    let files = dedupe_filenames(files);
    let inputs: Vec<ZipEntryInput> = files
        .iter()
        .map(|file| ZipEntryInput {
            name: &file.filename,
            data: &file.bytes,
            store_only: false,
        })
        .collect();
    let zip = zip_entries(&inputs);
    let filename = manifest
        .original_filename
        .filter(|name| name.to_lowercase().ends_with(".zip"))
        .unwrap_or_else(|| "hashwick-bundle.zip".to_string());
    Ok(vec![ReassembledFile {
        filename,
        mime_type: "application/zip".to_string(),
        bytes: zip,
    }])
}

// ---------------------------------------------------------------------------------------------
// Revision-1 single-container shells
// ---------------------------------------------------------------------------------------------

fn build_v1_file(
    manifest: &ShellManifest,
    shell: &HashMap<String, Vec<u8>>,
    decrypted: &HashMap<String, Vec<u8>>,
) -> Result<ReassembledFile, ClientError> {
    let statics = StaticLookup::root(shell);
    let bytes = match manifest.format.as_deref() {
        Some("epub") => {
            let chapters = manifest
                .epub_chapters
                .as_ref()
                .ok_or_else(|| shell_error("EPUB shell manifest has no chapter recipes"))?;
            let order = manifest.entry_order.as_deref().unwrap_or(&[]);
            build_epub_bytes(chapters, order, &statics, decrypted)?
        }
        Some("cbz") => {
            let pages = manifest
                .cbz_pages
                .as_ref()
                .ok_or_else(|| shell_error("CBZ shell manifest has no page recipes"))?;
            let order = manifest.entry_order.as_deref().unwrap_or(&[]);
            build_cbz_bytes(pages, order, &statics, decrypted)?
        }
        other => {
            return Err(shell_error(format!(
                "container shell has an unsupported format ({})",
                other.unwrap_or("missing")
            )))
        }
    };
    Ok(ReassembledFile {
        filename: manifest
            .original_filename
            .clone()
            .ok_or_else(|| shell_error("manifest is missing originalFilename"))?,
        mime_type: manifest.original_mime_type.clone().unwrap_or_default(),
        bytes,
    })
}

// ---------------------------------------------------------------------------------------------
// Revision-2 bundle shells
// ---------------------------------------------------------------------------------------------

fn build_bundle_entry(
    entry: &BundleManifestEntry,
    shell: &HashMap<String, Vec<u8>>,
    decrypted: &HashMap<String, Vec<u8>>,
) -> Result<ReassembledFile, ClientError> {
    match entry {
        BundleManifestEntry::Epub {
            entry_id,
            filename,
            mime_type,
            chapters,
            entry_order,
        } => {
            let statics = StaticLookup::prefixed(shell, entry_id);
            let bytes = build_epub_bytes(chapters, entry_order, &statics, decrypted)?;
            Ok(ReassembledFile {
                filename: filename.clone(),
                mime_type: mime_type.clone(),
                bytes,
            })
        }
        BundleManifestEntry::Cbz {
            entry_id,
            filename,
            mime_type,
            pages,
            entry_order,
        } => {
            let statics = StaticLookup::prefixed(shell, entry_id);
            let bytes = build_cbz_bytes(pages, entry_order, &statics, decrypted)?;
            Ok(ReassembledFile {
                filename: filename.clone(),
                mime_type: mime_type.clone(),
                bytes,
            })
        }
        BundleManifestEntry::File {
            filename,
            mime_type,
            slice_ids,
            ..
        } => {
            let mut bytes = Vec::new();
            for slice_id in slice_ids {
                bytes.extend_from_slice(
                    decrypted
                        .get(slice_id.as_str())
                        .ok_or_else(|| missing_slice(slice_id, filename))?,
                );
            }
            Ok(ReassembledFile {
                filename: filename.clone(),
                mime_type: mime_type.clone(),
                bytes,
            })
        }
        BundleManifestEntry::Raw {
            filename,
            mime_type,
            artifact_id,
            ..
        } => {
            let bytes = decrypted
                .get(artifact_id.as_str())
                .ok_or_else(|| missing_slice(artifact_id, filename))?
                .clone();
            Ok(ReassembledFile {
                filename: filename.clone(),
                mime_type: mime_type.clone(),
                bytes,
            })
        }
        BundleManifestEntry::FramedAudio {
            entry_id,
            filename,
            mime_type,
            format,
            has_prefix,
            has_suffix,
            slices,
        } => {
            let statics = StaticLookup::prefixed(shell, entry_id);
            let mut parts: Vec<Vec<u8>> = Vec::new();
            if *has_prefix {
                parts.push(
                    statics
                        .get("prefix.bin")
                        .ok_or_else(|| missing_static(entry_id, "prefix.bin", filename))?
                        .to_vec(),
                );
            }
            for slice in slices {
                let bytes = decrypted
                    .get(slice.slice_id.as_str())
                    .ok_or_else(|| missing_slice(&slice.slice_id, filename))?;
                let stripped = &bytes[slice.strip_prefix_bytes.min(bytes.len())..];
                let body = if format == "ogg" {
                    match (slice.ogg_start_seq, slice.ogg_last_header_type) {
                        (Some(start_seq), Some(last_header_type)) => {
                            restore_ogg_slice_pages(stripped, start_seq, last_header_type)?
                        }
                        _ => stripped.to_vec(),
                    }
                } else {
                    stripped.to_vec()
                };
                parts.push(body);
            }
            if *has_suffix {
                parts.push(
                    statics
                        .get("suffix.bin")
                        .ok_or_else(|| missing_static(entry_id, "suffix.bin", filename))?
                        .to_vec(),
                );
            }
            Ok(ReassembledFile {
                filename: filename.clone(),
                mime_type: mime_type.clone(),
                bytes: concat(&parts),
            })
        }
        BundleManifestEntry::Webm {
            entry_id,
            filename,
            mime_type,
            has_prefix,
            has_suffix,
            slices,
        } => {
            let statics = StaticLookup::prefixed(shell, entry_id);
            let mut parts: Vec<Vec<u8>> = Vec::new();
            if *has_prefix {
                parts.push(
                    statics
                        .get("prefix.bin")
                        .ok_or_else(|| missing_static(entry_id, "prefix.bin", filename))?
                        .to_vec(),
                );
            }
            for slice in slices {
                let bytes = decrypted
                    .get(slice.slice_id.as_str())
                    .ok_or_else(|| missing_slice(&slice.slice_id, filename))?;
                parts.push(bytes[slice.strip_prefix_bytes.min(bytes.len())..].to_vec());
            }
            if *has_suffix {
                parts.push(
                    statics
                        .get("suffix.bin")
                        .ok_or_else(|| missing_static(entry_id, "suffix.bin", filename))?
                        .to_vec(),
                );
            }
            Ok(ReassembledFile {
                filename: filename.clone(),
                mime_type: mime_type.clone(),
                bytes: concat(&parts),
            })
        }
        BundleManifestEntry::Fmp4 {
            entry_id,
            filename,
            mime_type,
            has_suffix,
            slices,
        } => {
            let statics = StaticLookup::prefixed(shell, entry_id);
            let init = statics
                .get("init.bin")
                .ok_or_else(|| missing_static(entry_id, "init.bin", filename))?;
            let mut parts: Vec<Vec<u8>> = vec![init.to_vec()];
            for slice in slices {
                let bytes = decrypted
                    .get(slice.slice_id.as_str())
                    .ok_or_else(|| missing_slice(&slice.slice_id, filename))?;
                let mut fragment = bytes[slice.strip_prefix_bytes.min(bytes.len())..].to_vec();
                if let Some(times) = slice
                    .track_base_decode_times
                    .as_ref()
                    .filter(|times| !times.is_empty())
                {
                    fragment = patch_fmp4_fragment_decode_times(&fragment, times);
                }
                parts.push(fragment);
            }
            if *has_suffix {
                parts.push(
                    statics
                        .get("suffix.bin")
                        .ok_or_else(|| missing_static(entry_id, "suffix.bin", filename))?
                        .to_vec(),
                );
            }
            Ok(ReassembledFile {
                filename: filename.clone(),
                mime_type: mime_type.clone(),
                bytes: concat(&parts),
            })
        }
        BundleManifestEntry::ImageStrips { filename, .. } => {
            Err(unsupported_entry("image-strips", filename))
        }
        BundleManifestEntry::Pdf { filename, .. } => Err(unsupported_entry("pdf", filename)),
    }
}

// ---------------------------------------------------------------------------------------------
// EPUB / CBZ container assembly
// ---------------------------------------------------------------------------------------------

fn build_epub_bytes(
    chapters: &[EpubChapterRecipe],
    entry_order: &[String],
    statics: &StaticLookup,
    decrypted: &HashMap<String, Vec<u8>>,
) -> Result<Vec<u8>, ClientError> {
    let mut final_files: Vec<(String, Vec<u8>)> = Vec::with_capacity(chapters.len());
    for chapter in chapters {
        let mut stitched = String::with_capacity(chapter.prefix.len() + chapter.suffix.len());
        stitched.push_str(&chapter.prefix);
        for slice_id in &chapter.slice_ids {
            let part = decrypted
                .get(slice_id.as_str())
                .ok_or_else(|| missing_slice(slice_id, &chapter.zip_path))?;
            // Chapter slices are XHTML text; invalid UTF-8 is replaced like the browser.
            stitched.push_str(&String::from_utf8_lossy(part));
        }
        stitched.push_str(&chapter.suffix);
        final_files.push((chapter.zip_path.clone(), stitched.into_bytes()));
    }
    Ok(assemble_container_zip(
        entry_order,
        &final_files,
        statics,
        true,
    ))
}

fn build_cbz_bytes(
    pages: &[CbzPageRecipe],
    entry_order: &[String],
    statics: &StaticLookup,
    decrypted: &HashMap<String, Vec<u8>>,
) -> Result<Vec<u8>, ClientError> {
    let mut final_files: Vec<(String, Vec<u8>)> = Vec::with_capacity(pages.len());
    for page in pages {
        let bytes = decrypted
            .get(page.slice_id.as_str())
            .ok_or_else(|| missing_slice(&page.slice_id, &page.zip_path))?;
        final_files.push((page.zip_path.clone(), bytes.clone()));
    }
    Ok(assemble_container_zip(
        entry_order,
        &final_files,
        statics,
        false,
    ))
}

/// Rebuild a container ZIP: manifest-ordered entries first (stored `mimetype` for EPUB),
/// then any remaining stitched files.
fn assemble_container_zip(
    entry_order: &[String],
    final_files: &[(String, Vec<u8>)],
    statics: &StaticLookup,
    store_mimetype: bool,
) -> Vec<u8> {
    let mut ordered: Vec<(String, &[u8], bool)> = Vec::new();
    let mut emitted: HashSet<&str> = HashSet::new();
    for name in entry_order {
        let data = final_files
            .iter()
            .find(|(final_name, _)| final_name == name)
            .map(|(_, data)| data.as_slice())
            .or_else(|| statics.get(name));
        let Some(data) = data else { continue };
        emitted.insert(name.as_str());
        let store_only = store_mimetype && name == "mimetype";
        ordered.push((name.clone(), data, store_only));
    }
    for (name, data) in final_files {
        if emitted.contains(name.as_str()) {
            continue;
        }
        ordered.push((name.clone(), data.as_slice(), false));
    }
    let inputs: Vec<ZipEntryInput> = ordered
        .iter()
        .map(|(name, data, store_only)| ZipEntryInput {
            name,
            data,
            store_only: *store_only,
        })
        .collect();
    zip_entries(&inputs)
}

// ---------------------------------------------------------------------------------------------
// Ogg page restoration (port of slicers/audioSlicers.ts)
// ---------------------------------------------------------------------------------------------

struct OggPageRef {
    start: usize,
    end: usize,
    header_type: u8,
}

fn parse_ogg_pages(bytes: &[u8]) -> Option<Vec<OggPageRef>> {
    let mut pages = Vec::new();
    let mut offset = 0usize;
    while offset < bytes.len() {
        if offset + 27 > bytes.len() {
            return None;
        }
        if &bytes[offset..offset + 4] != b"OggS" || bytes[offset + 4] != 0 {
            return None;
        }
        let header_type = bytes[offset + 5];
        let seg_count = bytes[offset + 26] as usize;
        let seg_table_end = offset + 27 + seg_count;
        if seg_table_end > bytes.len() {
            return None;
        }
        let body_len: usize = bytes[offset + 27..seg_table_end]
            .iter()
            .map(|&lacing| lacing as usize)
            .sum();
        let end = seg_table_end + body_len;
        if end > bytes.len() {
            return None;
        }
        pages.push(OggPageRef {
            start: offset,
            end,
            header_type,
        });
        offset = end;
    }
    Some(pages)
}

/// Restore original Ogg sequence numbers, headerType flags, and CRCs during lossless reassembly.
fn restore_ogg_slice_pages(
    stripped: &[u8],
    start_seq: u32,
    last_header_type: u8,
) -> Result<Vec<u8>, ClientError> {
    let pages = parse_ogg_pages(stripped)
        .filter(|pages| !pages.is_empty())
        .ok_or_else(|| ClientError::InvalidInput("corrupted Ogg slice during reassembly".into()))?;
    let mut restored: Vec<Vec<u8>> = Vec::with_capacity(pages.len());
    for (index, page) in pages.iter().enumerate() {
        let original_type = if index == pages.len() - 1 {
            last_header_type
        } else {
            page.header_type
        };
        let seq = start_seq.wrapping_add(index as u32);
        restored.push(patch_ogg_page(
            &stripped[page.start..page.end],
            seq,
            original_type,
        ));
    }
    Ok(concat(&restored))
}

fn patch_ogg_page(page: &[u8], seq: u32, header_type: u8) -> Vec<u8> {
    let mut copy = page.to_vec();
    copy[5] = header_type;
    copy[18..22].copy_from_slice(&seq.to_le_bytes());
    let crc = ogg_page_crc(&copy);
    copy[22..26].copy_from_slice(&crc.to_le_bytes());
    copy
}

/// Ogg CRC-32: MSB-first, polynomial 0x04c11db7, bytes 22..=25 (the stored CRC) treated as zero.
fn ogg_page_crc(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0;
    for (index, &byte) in bytes.iter().enumerate() {
        let byte = if (22..=25).contains(&index) { 0 } else { byte };
        crc ^= u32::from(byte) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04c1_1db7
            } else {
                crc << 1
            };
        }
    }
    crc
}

// ---------------------------------------------------------------------------------------------
// fMP4 fragment patching (port of slicers/videoSlicers.ts)
// ---------------------------------------------------------------------------------------------

struct IsoBoxRef {
    kind: [u8; 4],
    start: usize,
    header_size: usize,
    end: usize,
}

fn parse_iso_boxes(bytes: &[u8], start: usize, end: usize) -> Vec<IsoBoxRef> {
    let mut boxes = Vec::new();
    let mut pos = start;
    while pos + 8 <= end {
        let size_raw =
            u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]);
        let kind = [
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ];
        let mut header_size = 8usize;
        let size: u64 = if size_raw == 1 {
            if pos + 16 > end {
                break;
            }
            let big = u64::from_be_bytes([
                bytes[pos + 8],
                bytes[pos + 9],
                bytes[pos + 10],
                bytes[pos + 11],
                bytes[pos + 12],
                bytes[pos + 13],
                bytes[pos + 14],
                bytes[pos + 15],
            ]);
            if big < 16 {
                break;
            }
            header_size = 16;
            big
        } else if size_raw == 0 {
            (end - pos) as u64
        } else {
            u64::from(size_raw)
        };
        let Some(size) = usize::try_from(size).ok() else {
            break;
        };
        if size < header_size || pos + size > end {
            break;
        }
        boxes.push(IsoBoxRef {
            kind,
            start: pos,
            header_size,
            end: pos + size,
        });
        pos += size;
    }
    boxes
}

fn find_iso_box<'a>(boxes: &'a [IsoBoxRef], kind: &[u8; 4]) -> Option<&'a IsoBoxRef> {
    boxes.iter().find(|box_| box_.kind == *kind)
}

/// Patch `tfdt` baseMediaDecodeTime values inside a fragment `moof` when reassembling fMP4.
fn patch_fmp4_fragment_decode_times(fragment: &[u8], times: &[TrackDecodeTime]) -> Vec<u8> {
    let mut copy = fragment.to_vec();
    let targets: HashMap<u32, u64> = times
        .iter()
        .filter_map(|time| {
            let base = time.base_decode_time.parse::<u64>().ok()?;
            Some((time.track_id, base))
        })
        .collect();

    let top_boxes = parse_iso_boxes(&copy, 0, copy.len());
    for moof in top_boxes.iter().filter(|box_| box_.kind == *b"moof") {
        let moof_children = parse_iso_boxes(&copy, moof.start + moof.header_size, moof.end);
        for traf in moof_children.iter().filter(|box_| box_.kind == *b"traf") {
            let traf_children = parse_iso_boxes(&copy, traf.start + traf.header_size, traf.end);
            let (Some(tfhd), Some(tfdt)) = (
                find_iso_box(&traf_children, b"tfhd"),
                find_iso_box(&traf_children, b"tfdt"),
            ) else {
                continue;
            };
            let tfhd_body = tfhd.start + tfhd.header_size;
            if tfhd_body + 8 > tfhd.end || tfhd_body + 8 > copy.len() {
                continue;
            }
            let track_id = u32::from_be_bytes([
                copy[tfhd_body + 4],
                copy[tfhd_body + 5],
                copy[tfhd_body + 6],
                copy[tfhd_body + 7],
            ]);
            let Some(&target_time) = targets.get(&track_id) else {
                continue;
            };
            let tfdt_body = tfdt.start + tfdt.header_size;
            if tfdt_body >= copy.len() {
                continue;
            }
            let version = copy[tfdt_body];
            if version == 1 && tfdt.end - tfdt_body >= 12 {
                copy[tfdt_body + 4..tfdt_body + 12].copy_from_slice(&target_time.to_be_bytes());
            } else if version == 0 && tfdt.end - tfdt_body >= 8 {
                copy[tfdt_body + 4..tfdt_body + 8]
                    .copy_from_slice(&(target_time as u32).to_be_bytes());
            }
        }
    }
    copy
}

// ---------------------------------------------------------------------------------------------
// Minimal deterministic ZIP reader/writer (port of zipArchive.ts)
// ---------------------------------------------------------------------------------------------

pub(crate) struct ZipEntryInput<'a> {
    pub name: &'a str,
    pub data: &'a [u8],
    /// Force method 0 (STORED) — required for the EPUB `mimetype` first entry.
    pub store_only: bool,
}

fn le_u16(bytes: &[u8], offset: usize) -> Result<u16, ClientError> {
    let slice = bytes
        .get(offset..offset + 2)
        .ok_or_else(|| ClientError::InvalidInput("truncated ZIP record".to_string()))?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn le_u32(bytes: &[u8], offset: usize) -> Result<u32, ClientError> {
    let slice = bytes
        .get(offset..offset + 4)
        .ok_or_else(|| ClientError::InvalidInput("truncated ZIP record".to_string()))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn put_le_u16(target: &mut [u8], offset: usize, value: u16) {
    target[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
}

fn put_le_u32(target: &mut [u8], offset: usize, value: u32) {
    target[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

/// Extract all file entries from a ZIP archive, verifying CRC-32 (like `unzipEntries`).
pub(crate) fn unzip_entries(zip: &[u8]) -> Result<HashMap<String, Vec<u8>>, ClientError> {
    let invalid = |what: &str| ClientError::InvalidInput(format!("invalid ZIP archive: {what}"));

    let min_eocd_offset = zip.len().saturating_sub(65_557);
    let mut eocd_offset: Option<usize> = None;
    if let Some(start) = zip.len().checked_sub(22) {
        let mut pos = start;
        loop {
            if le_u32(zip, pos)? == 0x0605_4b50 {
                eocd_offset = Some(pos);
                break;
            }
            if pos <= min_eocd_offset {
                break;
            }
            pos -= 1;
        }
    }
    let eocd = eocd_offset.ok_or_else(|| invalid("End of Central Directory record not found"))?;

    let total_entries = le_u16(zip, eocd + 10)? as usize;
    let cd_offset = le_u32(zip, eocd + 16)? as usize;
    let mut entries = HashMap::new();
    let mut pos = cd_offset;
    for _ in 0..total_entries {
        if pos + 46 > zip.len() || le_u32(zip, pos)? != 0x0201_4b50 {
            return Err(invalid("corrupted Central Directory header"));
        }
        let method = le_u16(zip, pos + 10)?;
        let expected_crc = le_u32(zip, pos + 16)?;
        let compressed_size = le_u32(zip, pos + 20)? as usize;
        let name_len = le_u16(zip, pos + 28)? as usize;
        let extra_len = le_u16(zip, pos + 30)? as usize;
        let comment_len = le_u16(zip, pos + 32)? as usize;
        let local_offset = le_u32(zip, pos + 42)? as usize;
        let name_bytes = zip
            .get(pos + 46..pos + 46 + name_len)
            .ok_or_else(|| invalid("truncated entry name"))?;
        let name = String::from_utf8_lossy(name_bytes).into_owned();
        pos += 46 + name_len + extra_len + comment_len;

        if name.ends_with('/') {
            continue;
        }
        if local_offset + 30 > zip.len() || le_u32(zip, local_offset)? != 0x0403_4b50 {
            return Err(invalid(&format!("missing local header for \"{name}\"")));
        }
        let local_name_len = le_u16(zip, local_offset + 26)? as usize;
        let local_extra_len = le_u16(zip, local_offset + 28)? as usize;
        let data_start = local_offset + 30 + local_name_len + local_extra_len;
        let raw = zip
            .get(data_start..data_start + compressed_size)
            .ok_or_else(|| invalid(&format!("truncated data for \"{name}\"")))?;

        let file_bytes = match method {
            0 => raw.to_vec(),
            8 => inflate_raw(raw).map_err(|error| {
                invalid(&format!("DEFLATE data for \"{name}\" is corrupt: {error}"))
            })?,
            other => {
                return Err(invalid(&format!(
                    "unsupported compression method {other} for \"{name}\""
                )))
            }
        };
        if crc32fast::hash(&file_bytes) != expected_crc {
            return Err(invalid(&format!("CRC-32 mismatch for \"{name}\"")));
        }
        entries.insert(name, file_bytes);
    }
    Ok(entries)
}

/// Create a standards-compliant deterministic ZIP, preserving input entry order (port of
/// `zipEntries`: stored/deflate per entry, fixed timestamps, no extra fields).
pub(crate) fn zip_entries(inputs: &[ZipEntryInput]) -> Vec<u8> {
    let mut local_parts: Vec<Vec<u8>> = Vec::with_capacity(inputs.len() * 2);
    let mut cd_parts: Vec<Vec<u8>> = Vec::with_capacity(inputs.len());
    let mut local_offset: u32 = 0;

    for entry in inputs {
        let name_bytes = entry.name.as_bytes();
        let checksum = crc32fast::hash(entry.data);
        let deflated = (!entry.store_only && entry.data.len() > 64)
            .then(|| deflate_raw(entry.data))
            .flatten();
        let use_deflate = deflated
            .as_ref()
            .is_some_and(|data| data.len() < entry.data.len());
        let method: u16 = if use_deflate { 8 } else { 0 };
        let payload: &[u8] = match deflated.as_deref() {
            Some(data) if use_deflate => data,
            _ => entry.data,
        };

        let mut local = vec![0u8; 30 + name_bytes.len()];
        put_le_u32(&mut local, 0, 0x0403_4b50);
        put_le_u16(&mut local, 4, 20);
        put_le_u16(&mut local, 6, 0x0800);
        put_le_u16(&mut local, 8, method);
        put_le_u16(&mut local, 10, 0);
        put_le_u16(&mut local, 12, 0x5421);
        put_le_u32(&mut local, 14, checksum);
        put_le_u32(&mut local, 18, payload.len() as u32);
        put_le_u32(&mut local, 22, entry.data.len() as u32);
        put_le_u16(&mut local, 26, name_bytes.len() as u16);
        put_le_u16(&mut local, 28, 0);
        local[30..].copy_from_slice(name_bytes);

        local_parts.push(local);
        local_parts.push(payload.to_vec());

        let mut central = vec![0u8; 46 + name_bytes.len()];
        put_le_u32(&mut central, 0, 0x0201_4b50);
        put_le_u16(&mut central, 4, 20);
        put_le_u16(&mut central, 6, 20);
        put_le_u16(&mut central, 8, 0x0800);
        put_le_u16(&mut central, 10, method);
        put_le_u16(&mut central, 12, 0);
        put_le_u16(&mut central, 14, 0x5421);
        put_le_u32(&mut central, 16, checksum);
        put_le_u32(&mut central, 20, payload.len() as u32);
        put_le_u32(&mut central, 24, entry.data.len() as u32);
        put_le_u16(&mut central, 28, name_bytes.len() as u16);
        put_le_u16(&mut central, 30, 0);
        put_le_u16(&mut central, 32, 0);
        put_le_u16(&mut central, 34, 0);
        put_le_u16(&mut central, 36, 0);
        put_le_u32(&mut central, 38, 0);
        put_le_u32(&mut central, 42, local_offset);
        central[46..].copy_from_slice(name_bytes);
        cd_parts.push(central);

        local_offset += (30 + name_bytes.len() + payload.len()) as u32;
    }

    let cd_size: u32 = cd_parts.iter().map(|part| part.len() as u32).sum();
    let mut out = Vec::with_capacity(local_offset as usize + cd_size as usize + 22);
    for part in local_parts {
        out.extend_from_slice(&part);
    }
    for part in cd_parts {
        out.extend_from_slice(&part);
    }
    let mut eocd = vec![0u8; 22];
    put_le_u32(&mut eocd, 0, 0x0605_4b50);
    put_le_u16(&mut eocd, 4, 0);
    put_le_u16(&mut eocd, 6, 0);
    put_le_u16(&mut eocd, 8, inputs.len() as u16);
    put_le_u16(&mut eocd, 10, inputs.len() as u16);
    put_le_u32(&mut eocd, 12, cd_size);
    put_le_u32(&mut eocd, 16, local_offset);
    put_le_u16(&mut eocd, 20, 0);
    out.extend_from_slice(&eocd);
    out
}

fn inflate_raw(data: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    DeflateDecoder::new(data).read_to_end(&mut out)?;
    Ok(out)
}

fn deflate_raw(data: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::with_capacity(data.len()), Compression::default());
    encoder.write_all(data).ok()?;
    encoder.finish().ok()
}

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

/// Shell static-asset lookup: root entries for revision-1 shells, `${entryId}/...` paths for
/// bundle entries.
struct StaticLookup<'a> {
    shell: &'a HashMap<String, Vec<u8>>,
    prefix: String,
}

impl<'a> StaticLookup<'a> {
    fn root(shell: &'a HashMap<String, Vec<u8>>) -> Self {
        Self {
            shell,
            prefix: String::new(),
        }
    }

    fn prefixed(shell: &'a HashMap<String, Vec<u8>>, entry_id: &str) -> Self {
        Self {
            shell,
            prefix: format!("{entry_id}/"),
        }
    }

    fn get(&self, path: &str) -> Option<&'a [u8]> {
        self.shell
            .get(&format!("{}{}", self.prefix, path))
            .map(|bytes| bytes.as_slice())
    }
}

fn concat(parts: &[Vec<u8>]) -> Vec<u8> {
    let total: usize = parts.iter().map(|part| part.len()).sum();
    let mut out = Vec::with_capacity(total);
    for part in parts {
        out.extend_from_slice(part);
    }
    out
}

fn dedupe_filenames(files: Vec<ReassembledFile>) -> Vec<ReassembledFile> {
    let mut used: HashSet<String> = HashSet::new();
    files
        .into_iter()
        .map(|file| {
            if used.insert(file.filename.clone()) {
                return file;
            }
            let dot = file.filename.rfind('.').filter(|&index| index > 0);
            let (base, ext) = match dot {
                Some(index) => (
                    file.filename[..index].to_string(),
                    file.filename[index..].to_string(),
                ),
                None => (file.filename.clone(), String::new()),
            };
            let mut counter: u32 = 2;
            let candidate = loop {
                let candidate = format!("{base} ({counter}){ext}");
                if used.insert(candidate.clone()) {
                    break candidate;
                }
                counter += 1;
            };
            ReassembledFile {
                filename: candidate,
                ..file
            }
        })
        .collect()
}

fn shell_error(message: impl Into<String>) -> ClientError {
    ClientError::InvalidInput(format!("container shell error: {}", message.into()))
}

fn missing_slice(id: &str, filename: &str) -> ClientError {
    shell_error(format!(
        "missing decrypted slice \"{id}\" for \"{filename}\""
    ))
}

fn missing_static(entry_id: &str, asset: &str, filename: &str) -> ClientError {
    shell_error(format!(
        "missing {asset} for \"{filename}\" (entry {entry_id})"
    ))
}

fn unsupported_entry(kind: &str, filename: &str) -> ClientError {
    ClientError::InvalidInput(format!(
        "reassembly for '{kind}' entries (\"{filename}\") is not supported by this client yet"
    ))
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn owned_entries(entries: &[(String, Vec<u8>, bool)]) -> Vec<ZipEntryInput<'_>> {
        entries
            .iter()
            .map(|(name, data, store_only)| ZipEntryInput {
                name,
                data,
                store_only: *store_only,
            })
            .collect()
    }

    /// Zip the (name, data, stored) tuples directly, owning them for the borrow window.
    fn zip_of(entries: Vec<(&str, Vec<u8>, bool)>) -> Vec<u8> {
        let owned: Vec<(String, Vec<u8>, bool)> = entries
            .into_iter()
            .map(|(name, data, store_only)| (name.to_string(), data, store_only))
            .collect();
        let inputs = owned_entries(&owned);
        zip_entries(&inputs)
    }

    fn manifest_entry(manifest: &serde_json::Value) -> Vec<u8> {
        manifest.to_string().into_bytes()
    }

    fn map(slices: &[(&str, &[u8])]) -> HashMap<String, Vec<u8>> {
        slices
            .iter()
            .map(|(id, bytes)| (id.to_string(), bytes.to_vec()))
            .collect()
    }

    #[test]
    fn zip_roundtrip_preserves_entries() {
        let compressible: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
        let zip = zip_of(vec![
            ("mimetype", b"application/epub+zip".to_vec(), true),
            ("data/payload.bin", compressible.clone(), false),
            ("empty/", Vec::new(), false),
        ]);
        let out = unzip_entries(&zip).expect("roundtrip");
        assert_eq!(out.len(), 2, "directory entries are skipped");
        assert_eq!(out["mimetype"], b"application/epub+zip".to_vec());
        assert_eq!(out["data/payload.bin"], compressible);
    }

    #[test]
    fn zip_reader_rejects_corruption() {
        let zip = zip_of(vec![("f.bin", b"payload".to_vec(), false)]);
        let mut corrupted = zip.clone();
        let data_offset = corrupted.len() - 22 - (46 + "f.bin".len()) - (8 + 6); // rough locate
        corrupted[data_offset] ^= 0xff;
        assert!(unzip_entries(&corrupted).is_err());
    }

    #[test]
    fn reassembles_v1_epub_shell() {
        let manifest = serde_json::json!({
            "version": 1,
            "format": "epub",
            "originalFilename": "book.epub",
            "originalMimeType": "application/epub+zip",
            "epubChapters": [
                { "zipPath": "ch1.xhtml", "prefix": "<html>", "suffix": "</html>", "sliceIds": ["s1", "s2"] }
            ],
            "entryOrder": ["mimetype", "ch1.xhtml", "META-INF/container.xml"]
        });
        let shell = zip_of(vec![
            ("mimetype", b"application/epub+zip".to_vec(), true),
            ("META-INF/container.xml", b"<container/>".to_vec(), false),
            (CONTAINER_MANIFEST_ENTRY, manifest_entry(&manifest), false),
        ]);
        let files =
            reassemble_random_sampling(&shell, &map(&[("s1", b"hello "), ("s2", b"world")]))
                .expect("v1 epub reassembly");

        assert_eq!(files.len(), 1);
        assert_eq!(files[0].filename, "book.epub");
        // `mimetype` must be the first, stored entry of a valid EPUB.
        assert_eq!(&files[0].bytes[30..38], b"mimetype");
        assert_eq!(le_u16(&files[0].bytes, 8).expect("method byte"), 0);
        let out = unzip_entries(&files[0].bytes).expect("valid output zip");
        assert_eq!(out["ch1.xhtml"], b"<html>hello world</html>".to_vec());
        assert_eq!(out["mimetype"], b"application/epub+zip".to_vec());
        assert_eq!(out["META-INF/container.xml"], b"<container/>".to_vec());
    }

    #[test]
    fn reassembles_v1_cbz_shell() {
        let manifest = serde_json::json!({
            "version": 1,
            "format": "cbz",
            "originalFilename": "comic.cbz",
            "originalMimeType": "application/vnd.comicbook+zip",
            "cbzPages": [{ "sliceId": "p1", "zipPath": "pages/001.jpg" }],
            "entryOrder": ["ComicInfo.xml", "pages/001.jpg"]
        });
        let shell = zip_of(vec![
            ("ComicInfo.xml", b"<comic/>".to_vec(), false),
            (CONTAINER_MANIFEST_ENTRY, manifest_entry(&manifest), false),
        ]);
        let files = reassemble_random_sampling(&shell, &map(&[("p1", b"\xff\xd8jpeg")]))
            .expect("v1 cbz reassembly");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].filename, "comic.cbz");
        let out = unzip_entries(&files[0].bytes).expect("valid output zip");
        assert_eq!(out["pages/001.jpg"], b"\xff\xd8jpeg".to_vec());
        assert_eq!(out["ComicInfo.xml"], b"<comic/>".to_vec());
    }

    #[test]
    fn reassembles_v2_bundle_into_zip() {
        let manifest = serde_json::json!({
            "version": 2,
            "originalFilename": "hashwick-bundle.zip",
            "originalMimeType": "application/zip",
            "entries": [
                { "kind": "raw", "entryId": "f0", "filename": "cover.png", "mimeType": "image/png", "artifactId": "f0-raw" },
                { "kind": "file", "entryId": "f1", "filename": "notes.txt", "mimeType": "text/plain", "sliceIds": ["f1-text-001", "f1-text-002"] },
                {
                    "kind": "epub",
                    "entryId": "f2",
                    "filename": "Book Two.epub",
                    "mimeType": "application/epub+zip",
                    "chapters": [{ "zipPath": "text/ch2.xhtml", "prefix": "<p>", "suffix": "</p>", "sliceIds": ["f2-slice-001"] }],
                    "entryOrder": ["mimetype", "text/ch2.xhtml"]
                }
            ]
        });
        let shell = zip_of(vec![
            ("f2/mimetype", b"application/epub+zip".to_vec(), true),
            (CONTAINER_MANIFEST_ENTRY, manifest_entry(&manifest), false),
        ]);
        let files = reassemble_random_sampling(
            &shell,
            &map(&[
                ("f0-raw", b"\x89PNG"),
                ("f1-text-001", b"part one;"),
                ("f1-text-002", b" part two"),
                ("f2-slice-001", b"chapter text"),
            ]),
        )
        .expect("v2 bundle reassembly");

        assert_eq!(files.len(), 1, "multi-file bundles become one zip");
        assert_eq!(files[0].filename, "hashwick-bundle.zip");
        let out = unzip_entries(&files[0].bytes).expect("valid output zip");
        assert_eq!(out["cover.png"], b"\x89PNG".to_vec());
        assert_eq!(out["notes.txt"], b"part one; part two".to_vec());
        let epub = out["Book Two.epub"].clone();
        let epub_entries = unzip_entries(&epub).expect("rebuilt epub");
        assert_eq!(
            epub_entries["text/ch2.xhtml"],
            b"<p>chapter text</p>".to_vec()
        );
        assert_eq!(epub_entries["mimetype"], b"application/epub+zip".to_vec());
    }

    #[test]
    fn dedupes_colliding_filenames_in_bundles() {
        let manifest = serde_json::json!({
            "version": 2,
            "originalFilename": "bundle.zip",
            "originalMimeType": "application/zip",
            "entries": [
                { "kind": "raw", "entryId": "f0", "filename": "dup.txt", "mimeType": "text/plain", "artifactId": "a0" },
                { "kind": "raw", "entryId": "f1", "filename": "dup.txt", "mimeType": "text/plain", "artifactId": "a1" }
            ]
        });
        let shell = zip_of(vec![(
            CONTAINER_MANIFEST_ENTRY,
            manifest_entry(&manifest),
            false,
        )]);
        let files =
            reassemble_random_sampling(&shell, &map(&[("a0", b"first"), ("a1", b"second")]))
                .expect("bundle reassembly");
        let out = unzip_entries(&files[0].bytes).expect("valid output zip");
        assert_eq!(out["dup.txt"], b"first".to_vec());
        assert_eq!(out["dup (2).txt"], b"second".to_vec());
    }

    #[test]
    fn reassembles_framed_audio_webm_and_fmp4() {
        // One minimal, CRC-valid Ogg page: "OggS", version 0, headerType 2, one 3-byte segment.
        let ogg_page = {
            let mut page = Vec::new();
            page.extend_from_slice(b"OggS");
            page.push(0);
            page.push(2);
            page.extend_from_slice(&[0u8; 8]); // granule
            page.extend_from_slice(&0x1d2c_3f4fu32.to_le_bytes()); // serial
            page.extend_from_slice(&99u32.to_le_bytes()); // placeholder seq
            page.extend_from_slice(&[0u8; 4]); // CRC (patched below)
            page.push(1); // one lacing value
            page.push(3); // three payload bytes
            page.extend_from_slice(b"abc");
            let crc = ogg_page_crc(&page);
            page[22..26].copy_from_slice(&crc.to_le_bytes());
            page
        };

        // One minimal moof/traf/tfhd/tfdt(v1) fragment for track 1 with base decode time 0.
        let moof_fragment = {
            let tfhd = {
                let mut body = Vec::new();
                body.extend_from_slice(&0u32.to_be_bytes()); // flags
                body.extend_from_slice(&1u32.to_be_bytes()); // track id
                let mut box_ = Vec::with_capacity(8 + body.len());
                box_.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
                box_.extend_from_slice(b"tfhd");
                box_.extend_from_slice(&body);
                box_
            };
            let tfdt = {
                let mut body = Vec::new();
                body.push(1); // version 1
                body.extend_from_slice(&[0u8; 3]); // flags
                body.extend_from_slice(&0u64.to_be_bytes()); // base decode time
                let mut box_ = Vec::with_capacity(8 + body.len());
                box_.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
                box_.extend_from_slice(b"tfdt");
                box_.extend_from_slice(&body);
                box_
            };
            let mut traf_body = Vec::new();
            traf_body.extend_from_slice(&tfhd);
            traf_body.extend_from_slice(&tfdt);
            let mut traf = Vec::with_capacity(8 + traf_body.len());
            traf.extend_from_slice(&((8 + traf_body.len()) as u32).to_be_bytes());
            traf.extend_from_slice(b"traf");
            traf.extend_from_slice(&traf_body);
            let mut moof = Vec::with_capacity(8 + traf.len());
            moof.extend_from_slice(&((8 + traf.len()) as u32).to_be_bytes());
            moof.extend_from_slice(b"moof");
            moof.extend_from_slice(&traf);
            moof
        };

        let manifest = serde_json::json!({
            "version": 2,
            "originalFilename": "hashwick-bundle.zip",
            "originalMimeType": "application/zip",
            "entries": [
                {
                    "kind": "framed-audio", "entryId": "f0", "filename": "song.mp3",
                    "mimeType": "audio/mpeg", "format": "mp3", "hasPrefix": true, "hasSuffix": true,
                    "slices": [{ "sliceId": "f0-audio-001", "stripPrefixBytes": 2 }]
                },
                {
                    "kind": "framed-audio", "entryId": "f1", "filename": "intro.ogg",
                    "mimeType": "audio/ogg", "format": "ogg", "hasPrefix": false, "hasSuffix": false,
                    "slices": [{
                        "sliceId": "f1-audio-001", "stripPrefixBytes": 0,
                        "oggStartSeq": 5, "oggLastHeaderType": 4
                    }]
                },
                {
                    "kind": "webm", "entryId": "f2", "filename": "clip.webm",
                    "mimeType": "video/webm", "hasPrefix": true, "hasSuffix": true,
                    "slices": [{ "sliceId": "f2-video-001", "stripPrefixBytes": 1 }]
                },
                {
                    "kind": "fmp4", "entryId": "f3", "filename": "movie.mp4",
                    "mimeType": "video/mp4", "hasSuffix": true,
                    "slices": [{
                        "sliceId": "f3-video-001", "stripPrefixBytes": 0,
                        "trackBaseDecodeTimes": [{ "trackId": 1, "baseDecodeTime": "777" }]
                    }]
                }
            ]
        });
        let shell = zip_of(vec![
            ("f0/prefix.bin", b"ID3-HEAD".to_vec(), false),
            ("f0/suffix.bin", b"TAG".to_vec(), false),
            ("f2/prefix.bin", b"EBML-HEAD".to_vec(), false),
            ("f2/suffix.bin", b"CUES".to_vec(), false),
            ("f3/init.bin", b"ftyp+moov".to_vec(), false),
            ("f3/suffix.bin", b"Z".to_vec(), false),
            (CONTAINER_MANIFEST_ENTRY, manifest_entry(&manifest), false),
        ]);
        let files = reassemble_random_sampling(
            &shell,
            &map(&[
                ("f0-audio-001", b"XX\x01\x02\x03".as_slice()),
                ("f1-audio-001", ogg_page.as_slice()),
                ("f2-video-001", b"Qcluster".as_slice()),
                ("f3-video-001", moof_fragment.as_slice()),
            ]),
        )
        .expect("media bundle reassembly");
        let out = unzip_entries(&files[0].bytes).expect("valid output zip");

        // MP3: prefix + stripped frame + tag.
        assert_eq!(out["song.mp3"], b"ID3-HEAD\x01\x02\x03TAG".to_vec());
        // OGG: sequence number and final page header type restored, CRC re-verified.
        let rebuilt_ogg = &out["intro.ogg"];
        assert_eq!(&rebuilt_ogg[18..22], &5u32.to_le_bytes());
        assert_eq!(rebuilt_ogg[5], 4);
        assert_eq!(
            u32::from_le_bytes([
                rebuilt_ogg[22],
                rebuilt_ogg[23],
                rebuilt_ogg[24],
                rebuilt_ogg[25]
            ]),
            ogg_page_crc(rebuilt_ogg)
        );
        // WebM: prefix + stripped cluster + suffix.
        assert_eq!(out["clip.webm"], b"EBML-HEADclusterCUES".to_vec());
        // fMP4: init + patched fragment (tfdt base 777) + suffix.
        let rebuilt_mp4 = &out["movie.mp4"];
        assert_eq!(&rebuilt_mp4[..9], b"ftyp+moov".as_slice());
        assert_eq!(&rebuilt_mp4[rebuilt_mp4.len() - 1..], b"Z".as_slice());
        let patched = &rebuilt_mp4[9..rebuilt_mp4.len() - 1];
        let boxes = parse_iso_boxes(patched, 0, patched.len());
        let moof = find_iso_box(&boxes, b"moof").expect("moof box");
        let moof_children = parse_iso_boxes(patched, moof.start + moof.header_size, moof.end);
        let traf = find_iso_box(&moof_children, b"traf").expect("traf box");
        let traf_children = parse_iso_boxes(patched, traf.start + traf.header_size, traf.end);
        let tfdt = find_iso_box(&traf_children, b"tfdt").expect("tfdt box");
        let body = &patched[tfdt.start + tfdt.header_size..];
        assert_eq!(u64::from_be_bytes(body[4..12].try_into().unwrap()), 777);
    }

    #[test]
    fn rejects_unsupported_entry_kinds_loudly() {
        let manifest = serde_json::json!({
            "version": 2,
            "originalFilename": "doc.pdf",
            "originalMimeType": "application/pdf",
            "entries": [
                { "kind": "pdf", "entryId": "f0", "filename": "doc.pdf", "mimeType": "application/pdf", "sliceIds": ["p1"] }
            ]
        });
        let shell = zip_of(vec![(
            CONTAINER_MANIFEST_ENTRY,
            manifest_entry(&manifest),
            false,
        )]);
        let error = reassemble_random_sampling(&shell, &map(&[("p1", b"%PDF")]))
            .expect_err("pdf entries are not supported");
        assert!(error.to_string().contains("pdf"));

        let manifest = serde_json::json!({
            "version": 2,
            "originalFilename": "pic.png",
            "originalMimeType": "image/png",
            "entries": [
                {
                    "kind": "image-strips", "entryId": "f0", "filename": "pic.png",
                    "mimeType": "image/png", "width": 4, "height": 4,
                    "originalMimeType": "image/png", "stripMimeType": "image/png",
                    "strips": [{ "sliceId": "s1", "y": 0, "stripHeight": 2 }]
                }
            ]
        });
        let shell = zip_of(vec![(
            CONTAINER_MANIFEST_ENTRY,
            manifest_entry(&manifest),
            false,
        )]);
        let error = reassemble_random_sampling(&shell, &map(&[("s1", b"png")]))
            .expect_err("image-strips entries are not supported");
        assert!(error.to_string().contains("image-strips"));
    }

    #[test]
    fn rejects_shells_without_manifests() {
        let shell = zip_of(vec![("unrelated.bin", b"x".to_vec(), false)]);
        let error =
            reassemble_random_sampling(&shell, &HashMap::new()).expect_err("manifest is mandatory");
        assert!(error.to_string().contains("reassembly manifest"));
    }
}
