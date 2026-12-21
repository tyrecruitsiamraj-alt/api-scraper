import { createHash } from 'node:crypto';
import { isPlaceholderPhotoHash } from '../../core/profile-photo.js';
import { BASE, fetchAsset } from './client.js';
import { externalId } from './api.js';

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function imageExt(buffer, contentType) {
  const hex = buffer.subarray(0, 4).toString('hex');
  if (hex.startsWith('ffd8ff')) return { ext: 'jpg', mime: 'image/jpeg' };
  if (hex.startsWith('89504e47')) return { ext: 'png', mime: 'image/png' };
  if (hex.startsWith('47494638')) return { ext: 'gif', mime: 'image/gif' };
  if (/png/i.test(contentType)) return { ext: 'png', mime: 'image/png' };
  return { ext: 'jpg', mime: 'image/jpeg' };
}

/**
 * JobThai profile image via resume_image.php (no separate attachments on this
 * platform's resume view — profile photo only). Returns bytea asset records.
 */
export async function collectAssetsForDb(request, record, _options = {}) {
  const id = externalId(record.source_url);
  if (!id) return [];
  // หน้าค้นใหม่ (21 ธ.ค. 2569): รูปอยู่ที่ www.jobthai.com/resume/<เลข>/image/<รหัสรูป> ตามที่ API บอก
  // ไม่มีรูป/ผู้สมัครซ่อนรูป = ไม่มีลิงก์ ไม่ต้องโหลด
  if (record.source === 'jobthai_api') return downloadProfile(request, record, record.profile_image_url);
  // Only pick a gender silhouette when gender is known — unknown defaults to
  // male and was attaching the wrong placeholder face for many women.
  const gender = /หญิง/.test(record.gender || '')
    ? 'f'
    : /ชาย/.test(record.gender || '')
      ? 'm'
      : '';
  const url = gender
    ? `${BASE}/service/resume_image.php?code=${id}&gender=${gender}&size=normal&unlock=1`
    : `${BASE}/service/resume_image.php?code=${id}&size=normal&unlock=1`;
  return downloadProfile(request, record, url);
}

async function downloadProfile(request, record, url) {
  if (!url) return [];
  record.profile_image_url = url;
  try {
    const { buffer, contentType } = await fetchAsset(request, url, record.source_url);
    // Real JobThai photos are larger; tiny buffers are empty/gender silhouettes.
    // เงาคน/"ปกปิดโดยผู้สมัคร" ใหญ่กว่า 2KB (3–9KB) จึงเทียบไบต์กับรูปแทนที่รู้จักด้วย
    const hash = buffer ? sha256(buffer) : '';
    if (!buffer || buffer.length < 2_048 || isPlaceholderPhotoHash(hash)) {
      record.profile_image_url = '';
      return [];
    }
    const { ext, mime } = imageExt(buffer, contentType);
    return [{
      kind: 'profile', title: 'profile', source_url: url,
      file_type: ext, mime, byte_size: buffer.length, sha256: hash,
      content: buffer, download_status: 'success',
    }];
  } catch (e) {
    return [{ kind: 'profile', title: 'profile', source_url: url, download_status: `error:${e.message}` }];
  }
}
