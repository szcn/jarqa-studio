---
name: smoke-testing
description: Yeni bir derleme ya da dağıtımın daha derin teste değip değmeyeceğini kısa sürede söyleyen, dar ve yüzeysel bir duman testi seti tanımlar ve devam et ya da durdur kararının ölçütlerini verir. Yeni sürüm ortama alındığında, ortam yeniden kurulduğunda ya da uzun bir test turuna başlamadan önce kullanılır.
metadata:
  studio-title: Smoke Testing
  studio-version: 1.0.0
  studio-author: JARQA Studio
  studio-domain: qa-general
  studio-tags: "duman testi, sürüm doğrulama, kritik yol, devam-durdur, sağlık denetimi"
  studio-task-types: "test_scenario_generation, test_plan_generation, ui_test, api_test"
  studio-supported-agents: "qa-orchestrator, ui-test-expert, api-test-expert"
  studio-required-capabilities: "test_design, test_planning"
---

# Smoke Testing

## Amaç

"Bu derleme test edilmeye değer mi?" sorusunu en çok 15 dakikada yanıtlayan, 5–15 senaryoluk bir set tanımlar. Duman testi kusur aramaz; ürünün ayakta olduğunu ve kritik yolların baştan sona geçilebildiğini doğrular.

## Ne zaman kullanılır

- Her yeni derleme ya da dağıtımdan hemen sonra.
- Test ortamı yeniden kurulduğunda ya da yapılandırma değiştiğinde.
- Kapsamlı bir test turundan önce giriş ölçütü olarak.
- Kullanılmaz: bir değişikliğin yan etkilerini aramak için (`regression-testing`); bir özelliği derinlemesine sınamak için.

## Girdiler

- Ürünün kritik kullanıcı yolları ya da uç noktaları.
- Dağıtımın içeriği (hangi bileşenler değişti) ve hedef ortam.
- Varsa: sağlık denetimi uçları, bağımlı servis listesi, önceki duman seti.

## Ön koşullar

- Derlemenin sürümü ya da commit kimliği biliniyor olmalı; duman sonucu bir sürüme bağlanır.
- Duman testi için ayrılmış, her koşuda aynı durumda başlayan test hesabı ve verisi tanımlı olmalı.

## İş akışı

1. **Kritik yolları seç** (zorunlu) — Kullanılamadığında ürünün "çalışmıyor" sayılacağı yolları listele: erişim (uygulama açılıyor), kimlik (giriş, çıkış), ürünün ana değeri (ör. sipariş oluşturma), para ya da veri yazan işlem, ana listeleme ya da arama.
   - Seçim ölçütü: iş sahibi "bu çalışmıyorsa sürümü geri alırım" diyor mu?
   - Aday yol sayısı 15'i aşıyorsa [risk matrisi](references/risk-matrix.md) ile puanlanır, en yüksek puanlılar alınır.
2. **Ortam sağlığını önce koy** (zorunlu) — Setin ilk senaryoları altyapıyı sınar: uygulama yanıt veriyor, sürüm bilgisi beklenen sürümü gösteriyor, veritabanı ve bağımlı servislerin sağlık uçları olumlu.
3. **Her yol için tek mutlu yol senaryosu yaz** (zorunlu) — [Senaryo şablonu](references/scenario-template.md) ile, yol başına bir pozitif senaryo. Negatif, sınır ve alternatif akış duman setine girmez.
   - Her senaryonun sonunda kalıcı etki doğrulanır (kayıt oluştu, listede görünüyor), yalnız "sayfa açıldı" değil.
4. **Seti sınırla** (zorunlu) — Toplam 5–15 senaryo, elle yürütmede en çok 15 dakika, otomatik yürütmede en çok 5 dakika. Sınırı aşan senaryo çıkarılır ya da gerileme setine taşınır.
5. **Sırayı ve bağımsızlığı kur** — Sıra: ortam sağlığı → kimlik → ana değer → yazma işlemleri → okuma ve listeleme. Her senaryo kendi verisini kurar ya da sabit duman verisini kullanır; bir senaryonun kalması sonrakileri yanlış yere "kaldı" yapmamalıdır.
6. **Devam et / durdur ölçütünü yaz** (zorunlu) — Karar kuralını açıkça tanımla (aşağıdaki karar noktaları) ve kararı kimin vereceğini belirt.
7. **Yürütülebilirliği işaretle** (zorunlu) — Her senaryoya [yürütme durumu](references/execution-status.md) belgesindeki durumlardan birini ver. Yürütme aracı sunulmuyorsa set tasarlanmış olarak teslim edilir; duman testi "yapıldı" denmez ve devam et / durdur kararı verilmez.
8. **Seti güncel tut** — Yeni kritik yol eklendiğinde ya da üretimde duman setinin yakalaması gereken bir kesinti yaşandığında set gözden geçirilir.

## Karar noktaları

- Eğer ortam sağlığı senaryolarından biri kalırsa, kalan senaryolar yürütülmez; sonuç "ortam hazır değil"dir ve ürün hakkında hüküm verilmez.
- Eğer herhangi bir kritik yol senaryosu kalırsa, karar "durdur"dur: derleme geri çevrilir, ayrıntılı teste başlanmaz. Duman setinde "kabul edilebilir kalma" yoktur.
- Eğer senaryo kaldı ama neden test verisi ya da ortam olabilirse, senaryo bir kez yinelenir; ikinci sonuç da "kaldı" ise `failure-verification` uygulanır ve karar o sonuca kadar "durdur" kalır.
- Eğer senaryo yürütülemediyse (araç, erişim, veri yok), sonuç "yürütülmedi"dir; "geçti" sayılarak devam kararı verilmez.
- Eğer set 15 dakikayı aşıyorsa, en düşük riskli senaryolar çıkarılır; süre sınırı gevşetilmez.
- Eğer dağıtım yalnız tek bir bileşeni değiştirdiyse, tam duman seti yine yürütülür; daraltma yapılmaz, değişen bileşen için gerekiyorsa bir senaryo eklenir.

## Kurallar

- Duman seti kararlı olmalıdır: aynı derlemede iki koşu aynı sonucu verir. Kararsız senaryo setten çıkarılır ve düzeltilene kadar geri alınmaz.
- Duman testinin geçmesi "ürün kusursuz" demek değildir; yalnız "derin teste hazır" demektir ve böyle raporlanır.
- Set üretimde koşulacaksa yalnız okuma yapan ya da kendi verisini temizleyen senaryolar içerir.
- Sonuç her zaman sürüm kimliği ve ortam adıyla birlikte bildirilir.

## Kalite kapıları

- Senaryo sayısı 5–15 arasında; tahmini toplam süre yazılmış ve sınırın altında.
- Belirlenen her kritik yolun tam bir senaryosu var; senaryosuz kritik yol sayısı 0.
- Setteki bütün senaryolar pozitif türde ve `critical` öncelikli.
- Her senaryonun beklenen sonucu kalıcı etkiyi ya da kullanıcıya görünen somut durumu doğruluyor.
- Devam et / durdur kuralı ve karar sahibi yazılı.

## Kanıt gereksinimleri

- Koşu kaydı: sürüm ya da commit, ortam, başlangıç ve bitiş zamanı, yürüten.
- Kalan her senaryo için başarısız adımın kanıtı (ekran görüntüsü, yanıt gövdesi, log satırı).
- Geçen senaryolar için en az son doğrulama adımının kanıtı.
- Kararın kendisi (devam / durdur / ortam hazır değil / yürütülmedi) ve dayandığı senaryo sonuçları.

## Çıktılar

- **Kritik yollar:** yol, neden kritik.
- **Duman seti:** sıralı senaryo listesi, her birinin tahmini süresi ve durumu.
- **Karar kuralı:** devam et / durdur ölçütü, karar sahibi.
- **Koşu sonucu** (yürütüldüyse): sürüm, ortam, senaryo başına hüküm ve kanıt, karar.
- **Yürütülmediyse:** nedeni ve yürütme için gerekenler.

## Referanslar

- [Senaryo şablonu](references/scenario-template.md)
- [Risk matrisi](references/risk-matrix.md)
- [Yürütme durumu ve dürüstlük kuralları](references/execution-status.md)
