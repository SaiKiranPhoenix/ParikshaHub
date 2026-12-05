import { createSeededRng, seededUuidV7 } from '@parikshahub/testkit';

export interface DistrictRef {
  code: string;
  name: string;
  neighborCodes: string[];
}

export interface CentreRef {
  centreId: string;
  centreCode: string;
  districtCode: string;
  name: string;
  seatsPerShift: number;
  groundFloorSeats: number;
  scribeSlots: number;
}

export interface DepartmentRef {
  departmentId: string;
  code: string;
  name: string;
}

export interface PostRef {
  code: string;
  departmentCode: string;
  title: string;
  vacancies: number;
}

export interface ReferenceCatalogue {
  districts: DistrictRef[];
  centres: CentreRef[];
  departments: DepartmentRef[];
  posts: PostRef[];
  reservationCategories: string[];
}

const DISTRICT_NAMES = [
  'Saptagiri Central', 'Godavari East', 'Godavari West', 'Krishna Delta', 'Guntur',
  'Prakasam', 'Nellore', 'Chittoor', 'Kadapa', 'Anantapur',
  'Kurnool', 'Vizag North', 'Vizag South', 'Vizianagaram', 'Srikakulam',
  'Nalgonda', 'Warangal', 'Khammam', 'Karimnagar', 'Nizamabad',
  'Adilabad', 'Medak', 'Mahbubnagar', 'Rangareddy', 'Tirupati',
  'Rajahmundry', 'Kakinada', 'Eluru', 'Ongole', 'Nandyal'
];

export function buildReferenceCatalogue(seed = 42): ReferenceCatalogue {
  const rng = createSeededRng(seed);
  const districts: DistrictRef[] = DISTRICT_NAMES.map((name, idx) => {
    const code = `D${String(idx + 1).padStart(2, '0')}`;
    const prev = `D${String(((idx + 29) % 30) + 1).padStart(2, '0')}`;
    const next = `D${String(((idx + 1) % 30) + 1).padStart(2, '0')}`;
    return { code, name, neighborCodes: [prev, next] };
  });

  // 450 centres (15 per district, 200..1200 seats)
  const centres: CentreRef[] = [];
  let centreCounter = 0;
  for (const d of districts) {
    for (let i = 1; i <= 15; i++) {
      centreCounter += 1;
      const seatsPerShift = rng.int(2, 12) * 100; // 200..1200
      const groundFloorSeats = Math.max(10, Math.floor(seatsPerShift * 0.08));
      const scribeSlots = Math.max(4, Math.floor(seatsPerShift * 0.02));
      centres.push({
        centreId: seededUuidV7(rng, 1_765_000_000_000 + centreCounter),
        centreCode: `${d.code}-C${String(i).padStart(2, '0')}`,
        districtCode: d.code,
        name: `${d.name} Govt College #${String(i)}`,
        seatsPerShift,
        groundFloorSeats,
        scribeSlots
      });
    }
  }

  // 40 departments x 80 posts = 3,200 posts
  const departments: DepartmentRef[] = [];
  const posts: PostRef[] = [];
  for (let d = 1; d <= 40; d++) {
    const code = `DEPT_${String(d).padStart(2, '0')}`;
    departments.push({
      departmentId: seededUuidV7(rng, 1_765_000_100_000 + d),
      code,
      name: `State Department ${String(d).padStart(2, '0')}`
    });
    for (let p = 1; p <= 80; p++) {
      const postIdx = (d - 1) * 80 + p;
      posts.push({
        code: `POST_${String(postIdx).padStart(4, '0')}`,
        departmentCode: code,
        title: `${code} Officer Grade-${String(((p - 1) % 4) + 1)} (#${String(p)})`,
        vacancies: rng.int(1, 5)
      });
    }
  }

  return {
    districts,
    centres,
    departments,
    posts,
    reservationCategories: ['UR', 'OBC', 'SC', 'ST', 'EWS', 'PwBD']
  };
}
