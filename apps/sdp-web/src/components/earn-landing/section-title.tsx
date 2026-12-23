import { FormHeadline } from "@/components/homepage/form-headline";
import page from "./earn-landing.module.css";

/** A section's headline: its letters rise out of a violet blur when it reaches the screen. */
export function SectionTitle({ children }: { children: string }) {
  return <FormHeadline as="h2" className={page.title} motion="bloom" parts={[children]} />;
}
