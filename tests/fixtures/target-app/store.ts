/** Pazar hedef uygulamasının bellek içi durumu ve tohum verisi. */

export const CATEGORIES = [
  { id: 'elektronik', label: 'Elektronik' },
  { id: 'ev-yasam', label: 'Ev ve Yaşam' },
  { id: 'vasita', label: 'Vasıta' },
  { id: 'giyim', label: 'Giyim' },
  { id: 'hobi', label: 'Hobi' },
] as const;

export type CategoryId = (typeof CATEGORIES)[number]['id'];

export interface Listing {
  id: number;
  title: string;
  category: CategoryId;
  price: number;
  city: string;
  description: string;
}

export interface User {
  id: number;
  email: string;
  password: string;
  name: string;
  phone: string;
  bio: string;
  age: number;
  locked: boolean;
}

export interface LoginFailure {
  count: number;
  lockedUntil: number;
}

export interface Store {
  users: Map<string, User>;
  /** oturum belirteci → e-posta */
  sessions: Map<string, string>;
  /** e-posta → ilan kimlikleri (eklenme sırasıyla) */
  favorites: Map<string, number[]>;
  loginFailures: Map<string, LoginFailure>;
  nextUserId: number;
}

const CITIES = ['İstanbul', 'Ankara', 'İzmir', 'Bursa', 'Antalya', 'Konya', 'Eskişehir'];

const SEED: ReadonlyArray<readonly [string, CategoryId, number]> = [
  ['iPhone 13 128 GB', 'elektronik', 28500],
  ['Üç kişilik kanepe', 'ev-yasam', 7500],
  ['2015 Renault Clio 1.5 dCi', 'vasita', 485000],
  ['Deri ceket, M beden', 'giyim', 2200],
  ['Akustik gitar', 'hobi', 3400],
  ['Samsung 55 inç televizyon', 'elektronik', 19750],
  ['Ahşap yemek masası', 'ev-yasam', 5600],
  ['2018 Volkswagen Polo 1.0 TSI', 'vasita', 720000],
  ['Kışlık bot, 42 numara', 'giyim', 1350],
  ['Dağ bisikleti 26 jant', 'hobi', 6800],
  ['Dizüstü bilgisayar 16 GB RAM', 'elektronik', 23999.5],
  ['Çalışma masası', 'ev-yasam', 1800],
  ['2012 Fiat Linea 1.3 Multijet', 'vasita', 365000],
  ['Yün kazak, L beden', 'giyim', 450],
  ['Satranç takımı', 'hobi', 300],
  ['Kablosuz kulaklık', 'elektronik', 1250],
  ['Kitaplık, beş raflı', 'ev-yasam', 950],
  ['2020 Honda PCX 125 motosiklet', 'vasita', 145000],
  ['Spor ayakkabı, 38 numara', 'giyim', 1700],
  ['Kamp çadırı, dört kişilik', 'hobi', 2750],
  ['Oyun konsolu', 'elektronik', 14500],
  ['Buzdolabı, No-Frost', 'ev-yasam', 11200],
  ['2016 Ford Focus 1.6 TDCi', 'vasita', 610000],
  ['Keten gömlek, S beden', 'giyim', 380],
  ['Dijital piyano', 'hobi', 9900],
  ['Tablet 10 inç', 'elektronik', 6400],
  ['Çamaşır makinesi 9 kg', 'ev-yasam', 8700],
  ['2010 Toyota Corolla 1.6', 'vasita', 410000],
  ['Trençkot, M beden', 'giyim', 1900],
  ['Puzzle 1000 parça', 'hobi', 120],
  ['Akıllı saat', 'elektronik', 3900],
  ['Halı 160x230', 'ev-yasam', 2400],
  ['2019 Dacia Duster 1.5 Blue dCi', 'vasita', 835000],
  ['Kot pantolon, 32 beden', 'giyim', 500],
  ['Fotoğraf makinesi tripodu', 'hobi', 650],
];

/** İlanlar değişmez; kimlikler 1–35, sıra sabittir. */
export const LISTINGS: readonly Listing[] = SEED.map(([title, category, price], index) => {
  const city = CITIES[index % CITIES.length] ?? 'İstanbul';
  return {
    id: index + 1,
    title,
    category,
    price,
    city,
    description: `${title}. Temiz kullanılmış, ${city} içinde elden teslim.`,
  };
});

export function findListing(id: number): Listing | undefined {
  return LISTINGS.find((listing) => listing.id === id);
}

export const SEED_PASSWORD = 'Pazar123!';

export function createStore(): Store {
  const users = new Map<string, User>();
  users.set('ayse@example.test', {
    id: 1,
    email: 'ayse@example.test',
    password: SEED_PASSWORD,
    name: 'Ayşe Yılmaz',
    phone: '0532 123 45 67',
    bio: 'Merhaba, ben Ayşe.',
    age: 34,
    locked: false,
  });
  users.set('kilitli@example.test', {
    id: 2,
    email: 'kilitli@example.test',
    password: SEED_PASSWORD,
    name: 'Kemal Demir',
    phone: '',
    bio: '',
    age: 41,
    locked: true,
  });
  return {
    users,
    sessions: new Map(),
    favorites: new Map(),
    loginFailures: new Map(),
    nextUserId: 3,
  };
}
