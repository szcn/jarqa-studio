/** Pazar API'sinin OpenAPI 3.1 belgesi; `/api/openapi.json` altında sunulur. */
import { CATEGORIES } from './store.ts';

type Json = Record<string, unknown>;

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });

const json = (schema: Json): Json => ({ 'application/json': { schema } });

const ok = (description: string, schema: Json): Json => ({ description, content: json(schema) });

const error = (description: string): Json => ({ description, content: json(ref('Error')) });

const UNAUTHORIZED = error('Oturum yok ya da geçersiz.');
const INVALID_JSON = error('Gövde geçerli bir JSON nesnesi değil.');
const VALIDATION = error('Alan doğrulaması başarısız; `error.fields` alan bazlı iletileri taşır.');
const SECURED = [{ cookieAuth: [] }, { bearerAuth: [] }];

const listingIdParam = {
  name: 'id',
  in: 'path',
  required: true,
  description: 'İlan kimliği.',
  schema: { type: 'integer', minimum: 1 },
};

export function openApiDocument(serverUrl: string): Json {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Pazar API',
      version: '1.0.0',
      description:
        'Pazar ilan sitesinin JSON API’si. Kimlik doğrulama oturum çereziyle ya da `POST /api/login` yanıtındaki belirteçle (`Authorization: Bearer`) yapılır. Bütün hata yanıtları `Error` şemasını kullanır.',
    },
    servers: [{ url: serverUrl }],
    tags: [
      { name: 'oturum', description: 'Giriş, çıkış, kayıt' },
      { name: 'ilanlar', description: 'İlan arama ve ayrıntı' },
      { name: 'favoriler', description: 'Kullanıcının favori ilanları' },
      { name: 'profil', description: 'Kullanıcı profili' },
      { name: 'sistem', description: 'Sağlık denetimi' },
    ],
    paths: {
      '/api/health': {
        get: {
          tags: ['sistem'],
          operationId: 'getHealth',
          summary: 'Sağlık denetimi',
          responses: { '200': ok('Sunucu ayakta.', ref('Health')) },
        },
      },
      '/api/login': {
        post: {
          tags: ['oturum'],
          operationId: 'login',
          summary: 'Giriş yap',
          description:
            'Başarılı girişte `pazar_session` çerezi (HttpOnly, SameSite=Lax) kurulur ve aynı belirteç gövdede döner. Bir e-posta için art arda 5 hatalı denemeden sonra o e-posta 60 saniye kilitlenir (429).',
          requestBody: { required: true, content: json(ref('LoginRequest')) },
          responses: {
            '200': {
              description: 'Giriş başarılı.',
              headers: {
                'Set-Cookie': {
                  description: 'Oturum çerezi `pazar_session`.',
                  schema: { type: 'string' },
                },
              },
              content: json(ref('LoginResponse')),
            },
            '400': INVALID_JSON,
            '401': error('E-posta ya da parola hatalı.'),
            '403': error('Hesap kilitli.'),
            '422': VALIDATION,
            '429': {
              description: 'Çok fazla hatalı deneme; geçici kilit.',
              headers: {
                'Retry-After': {
                  description: 'Kilidin bitmesine kalan saniye.',
                  schema: { type: 'integer' },
                },
              },
              content: json(ref('Error')),
            },
          },
        },
      },
      '/api/logout': {
        post: {
          tags: ['oturum'],
          operationId: 'logout',
          summary: 'Çıkış yap',
          description: 'Geçerli oturumu sonlandırır ve çerezi siler. Oturum yoksa da 204 döner.',
          responses: { '204': { description: 'Oturum sonlandırıldı.' } },
        },
      },
      '/api/me': {
        get: {
          tags: ['oturum'],
          operationId: 'getMe',
          summary: 'Oturum sahibini getir',
          security: SECURED,
          responses: { '200': ok('Oturum sahibi.', ref('User')), '401': UNAUTHORIZED },
        },
      },
      '/api/register': {
        post: {
          tags: ['oturum'],
          operationId: 'register',
          summary: 'Yeni hesap oluştur',
          description: 'Hesabı oluşturur; oturum açmaz.',
          requestBody: { required: true, content: json(ref('RegisterRequest')) },
          responses: {
            '201': ok('Hesap oluşturuldu.', ref('User')),
            '400': INVALID_JSON,
            '409': error('Bu e-posta ile kayıtlı bir hesap var.'),
            '422': VALIDATION,
          },
        },
      },
      '/api/listings': {
        get: {
          tags: ['ilanlar'],
          operationId: 'searchListings',
          summary: 'İlan ara',
          description:
            'Sonuçlar kimliğe göre artan sıradadır; sayfa başına 10 ilan döner. Son sayfadan büyük bir sayfa boş `items` ile 200 döner.',
          parameters: [
            {
              name: 'q',
              in: 'query',
              description: 'Başlık ve açıklamada büyük/küçük harf duyarsız arama.',
              schema: { type: 'string', maxLength: 100 },
            },
            {
              name: 'min',
              in: 'query',
              description: 'En düşük fiyat (dahil). `max` değerinden büyük olamaz.',
              schema: { type: 'number', minimum: 0 },
            },
            {
              name: 'max',
              in: 'query',
              description: 'En yüksek fiyat (dahil).',
              schema: { type: 'number', minimum: 0 },
            },
            { name: 'category', in: 'query', schema: ref('Category') },
            { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } },
          ],
          responses: {
            '200': ok('Arama sonucu.', ref('ListingPage')),
            '400': error('Geçersiz sorgu parametresi; `error.fields` parametreyi gösterir.'),
          },
        },
      },
      '/api/listings/{id}': {
        get: {
          tags: ['ilanlar'],
          operationId: 'getListing',
          summary: 'İlan ayrıntısı',
          parameters: [listingIdParam],
          responses: {
            '200': ok('İlan.', ref('Listing')),
            '400': error('Kimlik pozitif tam sayı değil.'),
            '404': error('İlan bulunamadı.'),
          },
        },
      },
      '/api/favorites': {
        get: {
          tags: ['favoriler'],
          operationId: 'listFavorites',
          summary: 'Favorileri listele',
          security: SECURED,
          responses: { '200': ok('Favoriler.', ref('FavoriteList')), '401': UNAUTHORIZED },
        },
      },
      '/api/favorites/{id}': {
        put: {
          tags: ['favoriler'],
          operationId: 'addFavorite',
          summary: 'İlanı favorilere ekle',
          description: 'Yinelenen çağrı güvenlidir. Kullanıcı başına en çok 5 favori tutulur.',
          security: SECURED,
          parameters: [listingIdParam],
          responses: {
            '200': ok('İlan favorilerde.', ref('FavoriteState')),
            '400': error('Kimlik pozitif tam sayı değil.'),
            '401': UNAUTHORIZED,
            '404': error('İlan bulunamadı.'),
            '409': error('Favori sınırı (5) dolu.'),
          },
        },
        delete: {
          tags: ['favoriler'],
          operationId: 'removeFavorite',
          summary: 'İlanı favorilerden kaldır',
          description: 'Yinelenen çağrı güvenlidir; ilan favorilerde değilse de 204 döner.',
          security: SECURED,
          parameters: [listingIdParam],
          responses: {
            '204': { description: 'İlan favorilerde değil.' },
            '400': error('Kimlik pozitif tam sayı değil.'),
            '401': UNAUTHORIZED,
            '404': error('İlan bulunamadı.'),
          },
        },
      },
      '/api/profile': {
        get: {
          tags: ['profil'],
          operationId: 'getProfile',
          summary: 'Profili getir',
          security: SECURED,
          responses: { '200': ok('Profil.', ref('Profile')), '401': UNAUTHORIZED },
        },
        put: {
          tags: ['profil'],
          operationId: 'updateProfile',
          summary: 'Profili güncelle',
          security: SECURED,
          requestBody: { required: true, content: json(ref('ProfileUpdate')) },
          responses: {
            '200': ok('Kaydedilen profil.', ref('Profile')),
            '400': INVALID_JSON,
            '401': UNAUTHORIZED,
            '422': VALIDATION,
          },
        },
      },
    },
    components: {
      securitySchemes: {
        cookieAuth: { type: 'apiKey', in: 'cookie', name: 'pazar_session' },
        bearerAuth: { type: 'http', scheme: 'bearer' },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', description: 'Makinece okunur hata kodu.' },
                message: { type: 'string', description: 'Kullanıcıya gösterilebilir ileti.' },
                fields: {
                  type: 'object',
                  description: 'Alan adı → ileti.',
                  additionalProperties: { type: 'string' },
                },
              },
            },
          },
        },
        Health: {
          type: 'object',
          required: ['status'],
          properties: { status: { type: 'string', const: 'ok' } },
        },
        Category: { type: 'string', enum: CATEGORIES.map((category) => category.id) },
        Listing: {
          type: 'object',
          required: ['id', 'title', 'category', 'price', 'city', 'description'],
          properties: {
            id: { type: 'integer', minimum: 1 },
            title: { type: 'string' },
            category: ref('Category'),
            price: { type: 'number', minimum: 0, description: 'Türk lirası.' },
            city: { type: 'string' },
            description: { type: 'string' },
          },
        },
        ListingPage: {
          type: 'object',
          required: ['items', 'page', 'pageSize', 'total', 'totalPages'],
          properties: {
            items: { type: 'array', maxItems: 10, items: ref('Listing') },
            page: { type: 'integer', minimum: 1 },
            pageSize: { type: 'integer', const: 10 },
            total: { type: 'integer', minimum: 0 },
            totalPages: { type: 'integer', minimum: 0 },
          },
        },
        FavoriteList: {
          type: 'object',
          required: ['items', 'limit'],
          properties: {
            items: { type: 'array', maxItems: 5, items: ref('Listing') },
            limit: { type: 'integer', const: 5 },
          },
        },
        FavoriteState: {
          type: 'object',
          required: ['listingId', 'favorite'],
          properties: {
            listingId: { type: 'integer', minimum: 1 },
            favorite: { type: 'boolean', const: true },
          },
        },
        User: {
          type: 'object',
          required: ['id', 'email', 'name'],
          properties: {
            id: { type: 'integer' },
            email: { type: 'string', format: 'email' },
            name: { type: 'string' },
          },
        },
        LoginRequest: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 1 },
            remember: {
              type: 'boolean',
              default: false,
              description: 'Doğruysa çerez 30 gün kalır; değilse tarayıcı oturumu boyunca.',
            },
          },
        },
        LoginResponse: {
          type: 'object',
          required: ['token', 'user'],
          properties: {
            token: { type: 'string', description: '`Authorization: Bearer` için belirteç.' },
            user: ref('User'),
          },
        },
        RegisterRequest: {
          type: 'object',
          required: ['name', 'email', 'password', 'age', 'acceptTerms'],
          properties: {
            name: { type: 'string', minLength: 2, maxLength: 50 },
            email: { type: 'string', format: 'email', maxLength: 254 },
            password: {
              type: 'string',
              minLength: 8,
              maxLength: 64,
              description: 'En az bir harf ve bir rakam içerir.',
            },
            age: { type: 'integer', minimum: 18, maximum: 120 },
            phone: {
              type: 'string',
              description:
                'İsteğe bağlı Türkiye cep telefonu (örnek: 0532 123 45 67, +90 532 123 45 67); boşluk, tire ve parantez yok sayılır. Boş dize kabul edilir.',
            },
            acceptTerms: { type: 'boolean', const: true },
          },
        },
        Profile: {
          type: 'object',
          required: ['email', 'displayName', 'phone', 'bio'],
          properties: {
            email: { type: 'string', format: 'email' },
            displayName: { type: 'string', minLength: 2, maxLength: 50 },
            phone: { type: 'string' },
            bio: { type: 'string', maxLength: 200 },
          },
        },
        ProfileUpdate: {
          type: 'object',
          required: ['displayName'],
          properties: {
            displayName: { type: 'string', minLength: 2, maxLength: 50 },
            phone: {
              type: 'string',
              description:
                'İsteğe bağlı Türkiye cep telefonu; boş dize telefonu siler, alan verilmezse değişmez.',
            },
            bio: {
              type: 'string',
              maxLength: 200,
              description: 'Alan verilmezse değişmez.',
            },
          },
        },
      },
    },
  };
}
