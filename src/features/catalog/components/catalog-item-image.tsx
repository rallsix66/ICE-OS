'use client';

import { useState } from 'react';
import styles from './catalog-detail.module.css';

/**
 * 商品详情 · 飞书产品实图。
 * 图片由服务端 /dashboard/catalog/[id]/image 读取（缓存 → 飞书下载）；
 * 没有图片、同号多行未确认或读取失败显示「暂无图片」，不显示破图。
 */
export function CatalogItemImage({ itemId, label }: { itemId: string; label: string }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  return (
    <figure className={styles.itemImage} data-testid="catalog-detail-image">
      {failed ? (
        <div className={styles.itemImageFallback} data-testid="catalog-detail-image-empty">
          <span>暂无图片</span>
        </div>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- 详情原图依赖浏览器会话，且原图尺寸随商品变化。
        <img
          className={styles.itemImageImg}
          src={`/dashboard/catalog/${itemId}/image`}
          alt={`${label} 飞书产品图片`}
          loading="lazy"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          data-testid="catalog-detail-image-img"
        />
      )}
      <figcaption className={styles.itemImageCaption}>
        {loaded && !failed ? '飞书商品表 · 产品图片' : failed ? '飞书商品表 · 暂无图片' : '飞书商品表 · 产品图片'}
      </figcaption>
    </figure>
  );
}
