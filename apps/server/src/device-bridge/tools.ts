/**
 * K-390 (Düzeltme 6): device.use as a ToolModule. A bridged mobile run starts on one device; a
 * job that asks for both platforms moves to the other one with this tool. Studio asks the same
 * computer for a device of that platform; when there is none the run keeps the device it had.
 * K-466: while another test of that person has it, the call waits for its turn in line.
 */
import { z } from 'zod';
import type { StudioTool } from '@studio/contracts';
import type { ToolModule } from '../agents/tool-catalog.ts';
import type { ToolSpec } from '../providers/types.ts';
import type { DeviceBridge } from './index.ts';

const PLATFORM_LABEL = { android: 'Android', ios: 'iOS' } as const;
const KIND_LABEL = { phone: 'telefon', emulator: 'emülatör', simulator: 'simülatör' } as const;

export function deviceBridgeToolModule(bridge: () => DeviceBridge | null): ToolModule {
  return {
    id: 'device-bridge',
    tools: {
      'device.use': {
        title: 'Cihaz değiştir',
        description:
          'Cihaz köprüsüyle koşan mobil testte öteki platformun cihazına geçer (Android ↔ iOS). O platformda kişinin başka bir testi sürüyorsa sırasını bekler. Cihaz yoksa nedeni tek cümleyle döner ve koşu önceki cihazla sürer.',
        mutating: true,
      },
    },
    available: () => bridge() !== null,
    build: (context) => {
      const current = bridge();
      if (!current) return {};
      return {
        'device.use': (): ToolSpec => ({
          id: 'device.use',
          description:
            "Mobil testte öteki platformun cihazına geçer (platform: 'android' | 'ios'); app verilirse Studio'da yüklü o test uygulamasını o platformun cihazına kurar. Yalnız testi isteyen kişinin bilgisayarındaki cihazla (cihaz köprüsü) koşan testte çalışır. Bir platformun testlerini bitirdikten sonra çağır. Başarılıysa mobil araçlar bundan sonra yeni cihazı sürer (kimliğini mobile_list_available_devices verir). O platformda kişinin başka bir testi sürüyorsa araç sırası gelene kadar bekler. Cihaz verilemezse dönen cümleyi o platformun testlerine engel nedeni olarak yaz; koşu önceki cihazla sürer.",
          input: {
            platform: z.enum(['android', 'ios']),
            app: z
              .string()
              .max(200)
              .optional()
              .describe(
                "Studio'da yüklü bir test uygulaması: adı, paketi ya da kimliği. Verilirse o uygulama bu platformun cihazına kurulur (etkin cihaz o platformdaysa cihaz değişmez).",
              ),
          },
          summarize: (args) =>
            'cihaz: ' +
            (args.platform === 'ios' ? 'iOS' : args.platform === 'android' ? 'Android' : ''),
          run: async (args) => {
            const platform = args.platform === 'ios' ? 'ios' : 'android';
            if (!current.bound(context.runId))
              return {
                text: 'Bu koşu cihaz köprüsüyle çalışmıyor; cihaz değiştirilemez. Elindeki cihazla sürdür.',
                isError: true,
              };
            const got = await current.use(
              context.runId,
              platform,
              typeof args.app === 'string' ? args.app : '',
            );
            if (!got.ok && got.unknownApp === true)
              return {
                text:
                  got.message +
                  ' Cihaz değişmedi; doğru adla yeniden çağır ya da uygulama kurdurmadan sürdür.',
                isError: true,
              };
            // K-469: neither the app on the new device nor the way back: the run has no device
            // to go on with, and is blocked with this sentence.
            if (!got.ok && got.stranded === true)
              return {
                text:
                  PLATFORM_LABEL[platform] +
                  ' cihazına geçilemedi: ' +
                  got.message +
                  ' Koşu önceki cihazla sürmüyor ve cihazsız kaldı: kalan testleri bu cümleyle engelli (blocked) yaz ve dur.',
                isError: true,
              };
            if (!got.ok)
              return {
                text:
                  PLATFORM_LABEL[platform] +
                  ' cihazına geçilemedi: ' +
                  got.message +
                  ' Bu platformun testlerini bu cümleyle engelli (blocked) yaz; koşu önceki cihazla sürüyor.',
                isError: true,
              };
            const device = got.device;
            return {
              text:
                'Etkin cihaz: ' +
                device.name +
                ' (' +
                PLATFORM_LABEL[device.platform] +
                (device.osVersion ? ' ' + device.osVersion : '') +
                ', ' +
                KIND_LABEL[device.kind] +
                '), kimliği ' +
                device.id +
                '. Mobil araçlar bundan sonra bu cihazı sürer.' +
                (got.app ? '\n' + got.app : '') +
                // K-431: a real iPhone was asked for; the run is on the simulator.
                (got.note ? '\n' + got.note : ''),
            };
          },
        }),
      } satisfies Partial<Record<StudioTool, () => ToolSpec | null>>;
    },
  };
}
