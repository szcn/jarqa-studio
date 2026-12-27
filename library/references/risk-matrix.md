# Risk matrisi

Risk puanı = olasılık × etki. İkisi de 1–5 ölçeğinde, aşağıdaki ölçütlerle verilir. Puan sıralama aracıdır; kesin ölçüm değildir ve gerekçesiyle birlikte yazılır.

## Olasılık (kusurun var olma ve ortaya çıkma olasılığı)

| Puan | Ölçüt |
| --- | --- |
| 1 | Değişmemiş, uzun süredir kararlı, basit mantık, otomatik testle kapsanıyor |
| 2 | Küçük değişiklik, iyi anlaşılmış alan, kısmi otomatik kapsam |
| 3 | Orta büyüklükte değişiklik ya da orta karmaşıklık; geçmişte seyrek kusur |
| 4 | Büyük değişiklik, çok dallı mantık, dış bağımlılık, belirsiz gereksinim ya da geçmişte sık kusur |
| 5 | Yeni ya da yeniden yazılmış kod, yeni teknoloji, sıkışık takvim, gereksinimi tartışmalı, testi yok |

## Etki (kusur üretimde ortaya çıkarsa sonuç)

| Puan | Ölçüt |
| --- | --- |
| 1 | Görsel kusur; kullanıcı fark etmeyebilir |
| 2 | Küçük rahatsızlık; kolay geçici çözüm var |
| 3 | İkincil işlev kullanılamıyor ya da ana işlevde zahmetli geçici çözüm |
| 4 | Ana işlev kullanılamıyor, çok kullanıcı etkileniyor, gelir ya da itibar kaybı |
| 5 | Veri kaybı ya da bozulması, güvenlik ya da gizlilik ihlali, yasal yükümlülük, mali kayıp |

## Matris

| Olasılık \ Etki | 1 | 2 | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- |
| **5** | 5 Orta | 10 Yüksek | 15 Yüksek | 20 Kritik | 25 Kritik |
| **4** | 4 Düşük | 8 Orta | 12 Yüksek | 16 Kritik | 20 Kritik |
| **3** | 3 Düşük | 6 Orta | 9 Orta | 12 Yüksek | 15 Yüksek |
| **2** | 2 Düşük | 4 Düşük | 6 Orta | 8 Orta | 10 Yüksek |
| **1** | 1 Düşük | 2 Düşük | 3 Düşük | 4 Düşük | 5 Orta |

## Düzeyden test derinliğine

| Düzey | Puan | Test derinliği | Senaryo önceliği |
| --- | --- | --- | --- |
| Kritik | 16–25 | Pozitif, negatif, sınır, durum geçişi, hata kurtarma, eşzamanlılık; bağımsız inceleme zorunlu | `critical` |
| Yüksek | 10–15 | Pozitif, negatif, sınır; ana hata yolları | `high` |
| Orta | 5–9 | Pozitif ve temel negatif | `medium` |
| Düşük | 1–4 | Tek pozitif senaryo ya da bilinçli olarak test dışı (gerekçesi yazılır) | `low` |

## Kurallar

- Etkisi 5 olan risk, olasılığı 1 olsa bile "Düşük" sayılmaz; en az "Orta" işlenir ve en az bir senaryoyla kapsanır.
- Olasılık bilgisi yoksa (değişiklik kapsamı, kusur geçmişi bilinmiyor) puan 3 alınır ve "Varsayım" olarak işaretlenir.
- Plan şemasına aktarırken Kritik ve Yüksek `high`, Orta `medium`, Düşük `low` olur; Kritik olanlar metinde ayrıca belirtilir.
- Puan, yeni bilgi geldiğinde (kusur bulundu, kapsam değişti) yeniden hesaplanır; eski puan silinmez, değişiklik nedeni yazılır.
