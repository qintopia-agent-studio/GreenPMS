/** The same portrait appears in the navigation, form header and conversation. */
export function Anan() {
  return <svg className="anan" viewBox="0 0 96 96" aria-hidden="true" focusable="false">
    <circle cx="48" cy="51" r="43" fill="#d1e9dc" />
    <path fill="#1a735d" d="M10 72Q15 63 34 60H62Q81 63 86 72A44 44 0 0 1 10 72"/>
    <path fill="#16594a" d="m27 66 5 23 8 3-4-29 27 1-7 29 10-3 4-25-13-4H35z"/>
    <path fill="#fff9eb" d="M32 62h32L49 92z"/>
    <path fill="#ecac85" d="M39 52h18v13l-9 9-9-9z"/>
    <path fill="#ffb559" d="m33 62 14 11 16-11-3 9-9 5 6 8-6 2-5-9-8-5z"/>
    <path fill="#d56d33" d="m46 72 6 1-1 5-5-1z"/>
    <g className="anan-head">
      <path fill="#203634" d="M14 53C7 33 15 7 37 5q13-3 22 2c22-1 32 24 22 49l4 7q-8 8-23 5L47 48 33 68q-15 2-23-5z"/>
      <path fill="#34504a" d="M16 48Q9 9 46 7 23 14 16 48M59 10q17 2 20 28Q72 20 59 10"/>
      <path fill="#eea27b" d="M26 40q-11-6-8 5 3 9 11 8h38q9 1 11-8 2-11-8-5"/>
      <path fill="#ffceaa" d="M22 36q16-5 25-20 6 12 27 18l-1 10q-2 18-24 22Q27 64 23 46z"/>
      <path fill="#f3af87" d="M23 40q19-10 24-24-2 16-24 26M47 17q7 16 26 20v-3z"/>
      <path d="M31 37q4-4 10-2m14 0q5-2 10 2" stroke="#614337" fill="none" strokeWidth="2.4" strokeLinecap="round"/>
      <g fill="#272c29" className="anan-eyes">
        <ellipse cx="36" cy="44" rx="3.5" ry="4.6"/><ellipse cx="60" cy="44" rx="3.5" ry="4.6"/>
        <g fill="white"><circle cx="37" cy="42" r="1.2"/><circle cx="61" cy="42" r="1.2"/></g>
      </g>
      <g fill="#ed8e73" opacity=".65"><ellipse cx="31" cy="51" rx="5" ry="2.8"/><ellipse cx="65" cy="51" rx="5" ry="2.8"/></g>
      <path d="M42 54q6 6 12 0" stroke="#a44f42" strokeWidth="2.5" strokeLinecap="round" fill="none"/>
      <path fill="#ffcc7d" d="M70 21q-1-8 7-10 1 8-7 10m1 2q5-6 11-3-4 6-11 3"/>
      <circle cx="69" cy="23" r="2.7" fill="#fff7c3"/>
    </g>
  </svg>;
}
